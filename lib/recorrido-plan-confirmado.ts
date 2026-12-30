import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { agruparRecorridoPlan, validarEstructuraPlan, type AreaPlan, type ItemPlan } from "@/lib/estructura-plan-inspeccion";
export type LectorPlan = Pick<Prisma.TransactionClient, "$queryRaw">;
export async function obtenerPlanConfirmado(inspeccionId: string, db: LectorPlan = prisma) {
  const [plan] = await db.$queryRaw<Array<{ partidas: unknown; confirmadoEn: Date | null }>>`
    SELECT "partidas","confirmadoEn" FROM "PlanPrevioInspeccion" WHERE "inspeccionId"=${inspeccionId} LIMIT 1
  `;
  if (!plan?.confirmadoEn) return null;
  // Never fall back to the legacy catalog when a confirmed plan is malformed.
  return validarEstructuraPlan(plan.partidas);
}
export async function obtenerRecorridoConfirmado(inspeccionId: string, db: LectorPlan = prisma) {
  const plan = await obtenerPlanConfirmado(inspeccionId, db);
  if (!plan) return null;
  const [areas, items] = await Promise.all([
    db.$queryRaw<AreaPlan[]>`SELECT "id"::text,"codigo","nombre","estado","resultado" FROM "AreaInspeccion" WHERE "inspeccionId"=${inspeccionId} AND "origen"='PLAN_PREVIO' ORDER BY "orden"`,
    db.$queryRaw<ItemPlan[]>`SELECT g."id",g."areaId"::text,g."concepto",g."estadoV3" FROM "GuiaInspeccionItem" g LEFT JOIN "AreaInspeccion" a ON a."id"=g."areaId" WHERE g."inspeccionId"=${inspeccionId} AND (g."origenV3"='PLAN_PREVIO' OR a."origen"='PLAN_PREVIO') ORDER BY g."orden",g."creadoEn"`,
  ]);
  return agruparRecorridoPlan(plan, areas, items);
}
export async function validarCierrePlanConfirmado(inspeccionId: string) {
  let recorrido;
  try { recorrido = await obtenerRecorridoConfirmado(inspeccionId); }
  catch (e) { return e instanceof Error ? e.message : "El plan no está completo."; }
  if (!recorrido) return "No existe un plan confirmado.";
  const subpartidas = recorrido.flatMap(p => p.subpartidas);
  const pendientes = subpartidas.filter(s => s.resueltos !== s.items.length);
  if (pendientes.length) return `Faltan conceptos por resolver en ${pendientes.length} subpartida(s).`;
  const [estado] = await prisma.$queryRaw<Array<{ portadas: number; hallazgosIncompletos: number; conceptosIncompletos: number; sincronizaciones: number }>>`
    SELECT
      (SELECT COUNT(*)::int FROM "FotografiaArea" fa JOIN "AreaInspeccion" a ON a."id"=fa."areaId" WHERE a."inspeccionId"=${inspeccionId} AND a."codigo" IN ('FACHADA_PRINCIPAL','FACHADA_FRONTAL') AND fa."candidataPortada"=true) AS "portadas",
      (SELECT COUNT(*)::int FROM "Hallazgo" h WHERE h."inspeccionId"=${inspeccionId} AND (nullif(btrim(coalesce(h."descripcion",'')),'') IS NULL OR (SELECT COUNT(*) FROM "Fotografia" f WHERE f."hallazgoId"=h."id") NOT BETWEEN 1 AND 4)) AS "hallazgosIncompletos",
      (SELECT COUNT(*)::int FROM "GuiaInspeccionItem" g JOIN "AreaInspeccion" a ON a."id"=g."areaId"
       WHERE g."inspeccionId"=${inspeccionId} AND a."origen"='PLAN_PREVIO' AND (
         (g."estadoV3"='NO_APLICA' AND nullif(btrim(g."motivoNoAplica"),'') IS NULL)
         OR (g."estadoV3" IN ('REVISADO','CON_HALLAZGO') AND (
           nullif(btrim(g."observacion"),'') IS NULL
           OR (SELECT COUNT(*) FROM "FotografiaArea" fa WHERE fa."guiaItemId"=g."id") NOT BETWEEN 1 AND 4
           OR (g."requiereMedicion" AND (nullif(btrim(g."valorMedido"),'') IS NULL OR nullif(btrim(g."unidadMedida"),'') IS NULL))
         ))
       )) AS "conceptosIncompletos",
      (SELECT COUNT(*)::int FROM "OperacionCampoSync" WHERE "inspeccionId"=${inspeccionId} AND "estado"<>'PROCESADA') AS "sincronizaciones"
  `;
  if (!estado || estado.portadas !== 1) return "Debes conservar una fotografía de portada seleccionada.";
  if (estado.conceptosIncompletos) return "Existen conceptos con resultado, motivo No aplica, lectura o evidencias incompletas.";
  if (estado.hallazgosIncompletos) return "Existen hallazgos sin descripción final o evidencia completa.";
  if (estado.sincronizaciones) return "Hay operaciones de campo pendientes de sincronizar.";

  // Regularizar únicamente al solicitar el cierre, nunca al consultar una página.
  // Los conceptos ya cerrados son la fuente de verdad; no modificar sus datos.
  if (subpartidas.some(s => !s.cerrada)) {
    await prisma.$executeRaw`
      WITH candidatos AS (
        SELECT a."id", COUNT(g."id") AS total,
          COUNT(g."id") FILTER (WHERE g."estadoV3"='NO_APLICA') AS na,
          (SELECT COUNT(*) FROM "Hallazgo" h WHERE h."inspeccionId"=a."inspeccionId" AND h."areaId"=a."id") AS hallazgos
        FROM "AreaInspeccion" a
        JOIN "GuiaInspeccionItem" g ON g."areaId"=a."id" AND g."inspeccionId"=a."inspeccionId"
        WHERE a."inspeccionId"=${inspeccionId} AND a."origen"='PLAN_PREVIO'
          AND a."estado"<>'REVISADA' AND a."resultado" IS NULL
          AND EXISTS (SELECT 1 FROM "Inspeccion" i WHERE i."id"=a."inspeccionId" AND i."estado"='EN_PROCESO')
        GROUP BY a."id"
        HAVING bool_and(g."completado" AND g."cerradoEn" IS NOT NULL AND (
          (g."estadoV3"='NO_APLICA' AND nullif(btrim(g."motivoNoAplica"),'') IS NOT NULL)
          OR (g."estadoV3" IN ('REVISADO','CON_HALLAZGO')
            AND nullif(btrim(g."observacion"),'') IS NOT NULL
            AND (SELECT COUNT(*) FROM "FotografiaArea" fa WHERE fa."guiaItemId"=g."id") BETWEEN 1 AND 4
            AND (NOT g."requiereMedicion" OR (nullif(btrim(g."valorMedido"),'') IS NOT NULL AND nullif(btrim(g."unidadMedida"),'') IS NOT NULL)))
        ))
      )
      UPDATE "AreaInspeccion" a SET
        "estado"='REVISADA',
        "resultado"=CASE WHEN c.total=c.na THEN 'NO_APLICA' WHEN c.hallazgos>0 THEN 'CON_HALLAZGOS' ELSE 'SIN_HALLAZGOS' END,
        "comentarioFinal"=COALESCE(NULLIF(btrim(a."comentarioFinal"),''), CASE
          WHEN c.total=c.na THEN 'Todos los conceptos constan como No aplica con motivo registrado.'
          ELSE 'Cierre de subpartida a partir de conceptos resueltos. Hallazgos registrados: '||c.hallazgos::text||'.' END),
        "revisadaEn"=COALESCE(a."revisadaEn",NOW()),
        "cerradaEn"=COALESCE(a."cerradaEn",NOW()),
        "actualizadoEn"=NOW()
      FROM candidatos c WHERE a."id"=c."id"
        AND (c.total>c.na OR c.hallazgos=0)
        AND a."estado"<>'REVISADA' AND a."resultado" IS NULL
    `;
    const actualizado = await obtenerRecorridoConfirmado(inspeccionId);
    const faltantes = actualizado?.flatMap(p => p.subpartidas).filter(s => !s.cerrada);
    if (!actualizado || faltantes?.length) return "Hay subpartidas sin cierre válido. Revisa sus conceptos, evidencias y resultados.";
  }
  return null;
}
