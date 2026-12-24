"use server";

import { randomUUID } from "node:crypto";
import { RolUsuario, TipoEvento } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { auth } from "@/auth";
import { registrarAuditoria } from "@/lib/auditoria";
import { prisma } from "@/lib/prisma";
import { fachadaEditable } from "@/lib/fachada-pendiente";
import { eliminarArchivoStorage, subirArchivoStorage, urlFirmadaStorage } from "@/lib/storage-gateway";

function texto(fd: FormData, campo: string) {
  return String(fd.get(campo) ?? "").trim();
}

function volver(id: string, tipo: "ok" | "error", mensaje: string): never {
  redirect(`/panel/inspecciones/${id}/revision-inicial?fachada=1&${tipo}=${encodeURIComponent(mensaje)}`);
}

export async function importarFotoFachadaDesdeBase(formData: FormData) {
  const inspeccionId = texto(formData, "inspeccionId");
  const fotografiaOrigenId = texto(formData, "fotografiaOrigenId");
  if (!inspeccionId || !fotografiaOrigenId) redirect("/panel/inspecciones");

  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const [usuario, inspeccion] = await Promise.all([
    prisma.usuario.findUnique({
      where: { id: session.user.id },
      select: { id: true, rol: true, activo: true, inspector: { select: { id: true, activo: true } } },
    }),
    prisma.inspeccion.findUnique({
      where: { id: inspeccionId },
      select: {
        id: true,
        folio: true,
        estado: true,
        numeroInspeccion: true,
        inmuebleId: true,
        inspectorId: true,
        inspector: { select: { usuarioId: true } },
      },
    }),
  ]);

  if (!usuario?.activo || !inspeccion) redirect("/acceso");
  if (!(await fachadaEditable(inspeccionId, inspeccion.estado, inspeccion.numeroInspeccion))) {
    volver(inspeccionId, "error", "La fachada solo puede completarse antes de concluir el recorrido técnico.");
  }

  const inspectorAsignado =
    usuario.rol === RolUsuario.INSPECTOR &&
    Boolean(usuario.inspector?.activo) &&
    inspeccion.inspectorId === usuario.inspector?.id &&
    inspeccion.inspector?.usuarioId === usuario.id;
  const director = usuario.rol === RolUsuario.DIRECTOR;
  if (!inspectorAsignado && !director) redirect("/acceso");
  if (!inspeccion.inmuebleId) volver(inspeccionId, "error", "La inspección no tiene un inmueble vinculado para consultar evidencias históricas.");

  const existentes = await prisma.$queryRaw<Array<{ fotografiaId: string; ruta: string }>>`
    SELECT fa."fotografiaId", f."url" AS "ruta"
    FROM "FotografiaArea" fa
    JOIN "AreaInspeccion" a ON a."id" = fa."areaId"
    JOIN "Fotografia" f ON f."id" = fa."fotografiaId"
    WHERE a."inspeccionId" = ${inspeccionId} AND a."codigo" = 'FACHADA_PRINCIPAL'
  `;
  if (existentes.length > 0) {
    volver(inspeccionId, "error", "Ya existen fotografías de fachada en esta revisión. Si comenzaste la toma en sitio, debes completar las 4 y elegir la definitiva.");
  }

  const [origen] = await prisma.$queryRaw<Array<{ ruta: string; folio: string; inmuebleId: string | null }>>`
    SELECT f."url" AS "ruta", i."folio", i."inmuebleId"
    FROM "Fotografia" f
    JOIN "Inspeccion" i ON i."id" = f."inspeccionId"
    JOIN "FotografiaArea" fa ON fa."fotografiaId" = f."id"
    JOIN "AreaInspeccion" a ON a."id" = fa."areaId"
    WHERE f."id" = ${fotografiaOrigenId}
      AND i."id" <> ${inspeccionId}
      AND a."codigo" = 'FACHADA_PRINCIPAL'
    LIMIT 1
  `;
  if (!origen || origen.inmuebleId !== inspeccion.inmuebleId) {
    volver(inspeccionId, "error", "La fotografía seleccionada no pertenece al historial de este inmueble.");
  }

  const [area] = await prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "AreaInspeccion" ("inspeccionId","codigo","nombre","tipo","orden","origen","obligatoria")
    VALUES (${inspeccionId},'FACHADA_PRINCIPAL','Fachada principal','EXTERIOR',0,'BASE_DATOS_INMUEBLE',true)
    ON CONFLICT ("inspeccionId","codigo") DO UPDATE SET "nombre" = EXCLUDED."nombre", "origen" = EXCLUDED."origen"
    RETURNING "id"::text
  `;
  if (!area?.id) volver(inspeccionId, "error", "No fue posible preparar la evidencia de fachada.");

  const extension = origen.ruta.split(".").pop()?.toLowerCase() || "jpg";
  const rutaNueva = `${inspeccionId}/areas/${area.id}/${randomUUID()}.${extension}`;

  try {
    const url = await urlFirmadaStorage({ usuarioId: usuario.id, inspeccionId, ruta: origen.ruta }, 300);
    if (!url) volver(inspeccionId, "error", "No fue posible recuperar la fotografía histórica.");
    const respuesta = await fetch(url, { cache: "no-store" });
    if (!respuesta.ok) volver(inspeccionId, "error", "No fue posible recuperar la fotografía histórica.");
    const blob = await respuesta.blob();
    const tipo = blob.type || "image/jpeg";
    const archivo = new File([blob], `fachada-historica.${extension}`, { type: tipo });
    await subirArchivoStorage({ usuarioId: usuario.id, inspeccionId, ruta: rutaNueva, archivo });
  } catch (error) {
    console.error("Error al copiar fachada histórica:", error instanceof Error ? error.message : error);
    volver(inspeccionId, "error", "No fue posible copiar la fotografía al expediente actual.");
  }

  try {
    await prisma.$transaction(async (tx) => {
      const foto = await tx.fotografia.create({
        data: {
          inspeccionId,
          hallazgoId: null,
          url: rutaNueva,
          subidaPorId: usuario.id,
          descripcion: `Fachada principal definitiva · reutilizada de ${origen.folio} durante revisión final`,
        },
      });
      await tx.$executeRaw`
        INSERT INTO "FotografiaArea" ("fotografiaId","areaId","tipoEvidencia","orden","candidataReporte","candidataPortada")
        VALUES (${foto.id},${area.id}::uuid,'IDENTIFICACION',1,true,true)
      `;
    });
  } catch (errorDb) {
    await eliminarArchivoStorage({ usuarioId: usuario.id, inspeccionId, ruta: rutaNueva }).catch(() => undefined);
    throw errorDb;
  }

  await registrarAuditoria({
    tipo: TipoEvento.SUBIR_EVIDENCIA,
    entidad: "Fotografia",
    inspeccionId,
    usuarioId: usuario.id,
    descripcion: `${usuario.rol} seleccionó una fotografía histórica de fachada proveniente de ${origen.folio}; se copió al expediente ${inspeccion.folio} y quedó como fachada definitiva sin requerir cuatro tomas en sitio.`,
  });

  revalidatePath(`/panel/inspecciones/${inspeccionId}/revision-inicial`);
  revalidatePath(`/panel/inspecciones/${inspeccionId}/areas`);
  volver(inspeccionId, "ok", `Fotografía histórica de ${origen.folio} establecida como fachada definitiva.`);
}
