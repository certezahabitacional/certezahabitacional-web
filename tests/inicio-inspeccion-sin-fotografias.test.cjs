/* eslint-disable @typescript-eslint/no-require-imports -- Pruebas aisladas sin base de datos. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { stripTypeScriptTypes } = require("node:module");

const base = "app/panel/inspecciones/[id]/";
const leer = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const EstadoInspeccion = { PROGRAMADA: "PROGRAMADA", EN_PROCESO: "EN_PROCESO", REPORTE_PENDIENTE: "REPORTE_PENDIENTE", FINALIZADA: "FINALIZADA" };
const RolUsuario = { DIRECTOR: "DIRECTOR", INSPECTOR: "INSPECTOR", CLIENTE: "CLIENTE" };
const TipoEvento = { EDITAR: "EDITAR" };
const redirect = url => { throw new Error("REDIRECT:" + url); };

// Evalúa las acciones reales con dependencias sustituidas; no usa datos reales.
function cargar(ruta, deps, nombres) {
  const ts = leer(ruta).replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, "").replace(/^export\s+/gm, "");
  const js = stripTypeScriptTypes(ts, { mode: "strip" });
  return new Function(...Object.keys(deps), js + "\nreturn {" + nombres.join(",") + "};")(...Object.values(deps));
}
function datos() {
  const f = new FormData();
  f.set("inspeccionId", "expediente");
  return f;
}
function inicio(opciones = {}) {
  const registro = { estado: "PROGRAMADA", materializado: false };
  const inspeccion = { id: "expediente", folio: "PRUEBA", estado: EstadoInspeccion.PROGRAMADA, numeroInspeccion: 1, cotizacionId: "cot", inspectorId: "i", inspector: { usuarioId: "u" }, requiereGerenteZona: Boolean(opciones.gerente) };
  const usuario = { id: "u", rol: opciones.rol || RolUsuario.INSPECTOR, activo: true, inspector: { id: "i", activo: true } };
  const prisma = {
    usuario: { findUnique: async () => usuario },
    inspeccion: { findUnique: async () => inspeccion },
    $queryRaw: async (strings) => {
      assert.match(strings.join(""), /SolicitudCorreccionInspeccion/);
      return [{ total: opciones.pendientes || 0 }];
    },
    $transaction: async cb => cb({
      $queryRaw: async () => [{ estado: "PROGRAMADA" }],
      inspeccion: { update: async ({data}) => { registro.estado = data.estado; } },
    }),
  };
  const { iniciarInspeccionConfirmada } = cargar(base + "revision-inicial/actions.ts", {
    EstadoInspeccion, RolUsuario, TipoEvento, redirect, prisma,
    auth: async () => ({ user: { id: "u" } }),
    obtenerPlanConfirmado: async () => opciones.sinPlan ? null : [{}],
    materializarPlanConfirmado: async () => { registro.materializado = true; },
    validarLiberacionCampoDesdeCaja: async () => opciones.sinPago ? { ok: false, error: "Saldo pendiente" } : { ok: true },
    obtenerAsignacionesInspeccion: async () => ({}),
    registrarAuditoria: async () => {}, revalidatePath: () => {},
  }, ["iniciarInspeccionConfirmada"]);
  return { ejecutar: () => iniciarInspeccionConfirmada(datos()), registro };
}
test("iniciar V1 no consulta ni exige fotografías; materializa el plan y entra al recorrido", async () => {
  const { ejecutar, registro } = inicio();
  await assert.rejects(ejecutar(), /REDIRECT:.*\/flujo$/);
  assert.equal(registro.estado, "EN_PROCESO");
  assert.equal(registro.materializado, true);
});
for (const [opciones, esperado] of [
  [{ pendientes: 1 }, /correcci%C3%B3n/i], [{ sinPlan: true }, /plan/], [{ sinPago: true }, /Saldo/],
  [{ gerente: true }, /Gerente/], [{ rol: RolUsuario.CLIENTE }, /acceso/],
]) {
  test("inicio conserva control: " + JSON.stringify(opciones), async () => {
    const { ejecutar, registro } = inicio(opciones);
    await assert.rejects(ejecutar(), esperado);
    assert.equal(registro.estado, "PROGRAMADA");
    assert.equal(registro.materializado, false);
  });
}
test("permite completar fachada en V1 activa, no en visitas cerradas o después de concluir", async () => {
  let control = {};
  const { fachadaEditable } = cargar("lib/fachada-pendiente.ts", {
    EstadoInspeccion, prisma: { $queryRaw: async () => [control] },
  }, ["fachadaEditable"]);
  assert.equal(await fachadaEditable("x", "PROGRAMADA", 1), true);
  assert.equal(await fachadaEditable("x", "EN_PROCESO", 1), true);
  assert.equal(await fachadaEditable("x", "EN_PROCESO", 2), false);
  assert.equal(await fachadaEditable("x", "FINALIZADA", 1), false);
  control = { inspeccionTecnicaConcluidaEn: new Date() };
  assert.equal(await fachadaEditable("x", "EN_PROCESO", 1), false);
});
test("guarda borrador sin fotos ni cerrar concepto y lo conserva al cambiar evidencias", async () => {
  const escrituras = [];
  const prisma = {
    usuario: { findUnique: async () => ({ id: "u", rol: RolUsuario.INSPECTOR, activo: true, inspector: { id: "i", activo: true } }) },
    inspeccion: { findUnique: async () => ({ estado: EstadoInspeccion.EN_PROCESO, numeroInspeccion: 1, inspectorId: "i" }) },
    $queryRaw: async (strings) => strings.join("").includes('FROM "GuiaInspeccionItem" g')
      ? [{ id:"c", areaNombre:"Sala", concepto:"Piso", estadoV3:"PENDIENTE", fotos:0, observacion:JSON.stringify({descripcionIa:"Previo"}), valorMedido:null, valorProyecto:null, unidadMedida:null }]
      : [{ id: "a", nombre:"Sala", estado:"PENDIENTE" }],
    $executeRaw: async (strings, ...values) => { escrituras.push({ sql: strings.join("?"), values }); return 1; },
  };
  const { guardarBorradorConceptoAreaV1, conservarBorrador } = cargar(base + "campo-v1/conceptos-actions.ts", {
    EstadoInspeccion, RolUsuario, TipoEvento, redirect, prisma,
    auth: async () => ({ user: { id:"u" } }),
    registrarAuditoria: async () => {}, revalidatePath: () => {},
  }, ["guardarBorradorConceptoAreaV1", "conservarBorrador"]);
  const f = datos();
  for (const [k,v] of Object.entries({ areaId:"a", itemId:"c", descripcionFinal:"Revisar el piso", clasificacion:"O", prioridad:"P4", valorMedido:"2", unidadMedida:"cm" })) f.set(k,v);
  await assert.rejects(guardarBorradorConceptoAreaV1(f), /Borrador\+guardado/);
  assert.equal(escrituras.length,1);
  assert.match(escrituras[0].sql,/AND "estadoV3"='PENDIENTE'/);
  assert.doesNotMatch(escrituras[0].sql,/"completado"=true|SET "estadoV3"/);
  const observacion = JSON.parse(escrituras[0].values[0]);
  assert.equal(observacion.borrador.descripcion,"Revisar el piso");
  assert.equal(observacion.descripcionIa,"Previo");
  assert.equal(JSON.parse(conservarBorrador(escrituras[0].values[0])).borrador.descripcion,"Revisar el piso");
  assert.equal(JSON.parse(conservarBorrador(escrituras[0].values[0])).descripcionIa,undefined);
});
test("interfaz no bloquea la navegación y conserva la validación de cierre", () => {
  const page = leer(base+"revision-inicial/page.tsx");
  const permiso = page.match(/const puedeIniciar = (.*);/)[1];
  assert.doesNotMatch(permiso,/foto/i);
  assert.doesNotMatch(leer(base+"revision-inicial/layout.tsx"),/<BloqueoSalidaRevision/);
  assert.match(leer(base+"campo-v1/RecorridoPlanConfirmado.tsx"),/revision-inicial\?fachada=1/);
  assert.match(leer(base+"campo-v1/ConceptoAreaCard.tsx"),/formAction=\{guardarBorradorConceptoAreaV1\} formNoValidate/);
  assert.match(leer("lib/recorrido-plan-confirmado.ts"),/estado\.portadas !== 1/);
});
