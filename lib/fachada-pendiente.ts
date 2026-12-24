import { EstadoInspeccion } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// La portada se puede diferir hasta antes de concluir el recorrido técnico V1.
// No habilita edición de datos previos ni de expedientes finalizados.
export async function fachadaEditable(inspeccionId: string, estado: EstadoInspeccion, numeroInspeccion: number) {
  if (estado === EstadoInspeccion.PROGRAMADA) return true;
  if (estado !== EstadoInspeccion.EN_PROCESO || numeroInspeccion !== 1) return false;
  const [control] = await prisma.$queryRaw<Array<{ inspeccionTecnicaConcluidaEn: Date | null; campoFinalizadoEn: Date | null }>>`
    SELECT "inspeccionTecnicaConcluidaEn","campoFinalizadoEn" FROM "InspeccionControlV2" WHERE "inspeccionId"=${inspeccionId} LIMIT 1
  `;
  return !control?.inspeccionTecnicaConcluidaEn && !control?.campoFinalizadoEn;
}
