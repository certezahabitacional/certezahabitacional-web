/* eslint-disable @typescript-eslint/no-require-imports -- Pruebas aisladas sin base de datos. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const leer = p => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const codigo = ts.transpileModule(leer("components/inspecciones/RecorridoConceptos.tsx"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  reportDiagnostics: true,
});
assert.equal(codigo.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
const modulo = { exports: {} };
new Function("require", "module", "exports", codigo.outputText)(require, modulo, modulo.exports);
const { default: Recorrido, destinoConcepto } = modulo.exports;
const base = "/panel/inspecciones/prueba/campo-v1";
const sala = [{ id: "a", concepto: "Piso", estadoV3: "REVISADO" }, { id: "b", concepto: "Ventana", estadoV3: "PENDIENTE" }];
const cocina = [{ id: "c", concepto: "Piso", estadoV3: "PENDIENTE" }, { id: "d", concepto: "Gas", estadoV3: "NO_APLICA" }];
const grupos = [
  { etiqueta: "1. Interior · Sala", ruta: base + "?area=sala", conceptos: sala },
  { etiqueta: "2. Instalaciones · Cocina", ruta: base + "?area=cocina", conceptos: cocina },
];
function html(extra = {}) {
  return renderToStaticMarkup(React.createElement(Recorrido, {
    usuarioId: "inspector", inspeccionId: "prueba", partida: "Sala", ruta: base + "?area=sala",
    conceptos: sala, children: sala.map(c => React.createElement("p", { key: c.id }, c.concepto)), ...extra,
  }));
}
test("el selector existente incluye todos los conceptos, sin excluir pendientes de otra subpartida", () => {
  const resultado = html({ grupos });
  assert.match(resultado, /4 de toda la inspección/);
  assert.match(resultado, /<optgroup label="1\. Interior · Sala">/);
  assert.match(resultado, /<optgroup label="2\. Instalaciones · Cocina">/);
  for (const id of ["a","b","c","d"]) assert.match(resultado, new RegExp('value="' + id + '"'));
  assert.match(resultado, /value="c"[^>]*>Piso · Pendiente/);
  assert.match(resultado, /value="d"[^>]*>Gas · No aplica/);
  assert.doesNotMatch(resultado, /<option[^>]*disabled/);
});
test("cada ID de otro grupo abre la partida y el concepto concretos, aunque tengan el mismo nombre", () => {
  assert.equal(destinoConcepto(grupos, "a"), base + "?area=sala&foco=a#item-a");
  assert.equal(destinoConcepto(grupos, "c"), base + "?area=cocina&foco=c#item-c");
  assert.equal(destinoConcepto(grupos, "d"), base + "?area=cocina&foco=d#item-d");
  assert.equal(destinoConcepto(grupos, "inexistente"), null);
});
test("se conserva el selector local en pantallas que no reciben el catálogo completo", () => {
  const resultado = html();
  assert.match(resultado, /value="a"/);
  assert.match(resultado, /value="b"/);
  assert.doesNotMatch(resultado, /value="c"|de toda la inspección/);
});
test("el recorrido confirmado alimenta todos los grupos; los enlaces legados ya no excluyen pendientes", () => {
  const plan = leer("app/panel/inspecciones/[id]/campo-v1/RecorridoPlanConfirmado.tsx");
  assert.match(plan, /partidas\.flatMap\(p => p\.subpartidas\.map/);
  assert.match(plan, /conceptos: sub\.items\.map/);
  assert.match(plan, /grupos=\{grupos\}/);
  const anterior = leer("app/panel/inspecciones/[id]/campo-v1/page.tsx");
  assert.doesNotMatch(anterior, /IR A PARTIDA \/ CONCEPTO INSPECCIONADO|return inspeccionado|<span key=\{p\.id\}[^>]*>\{tituloPartida\(p\.concepto\)\} · Pendiente/);
  assert.match(anterior, /puntos-criticos\?punto=.*&foco=/);
  assert.match(anterior, /campo-v1\?area=.*&foco=/);
});
