import { redisConnection } from "./connection";
import { ExportDispatcher } from "../../modules/report-cards/services/export-dispatcher";

/* The one fair dispatcher for report card exports, on the shared Redis connection. Created on first use so importing the container never opens Redis. */
let dispatcher: ExportDispatcher | null = null;
export const getExportDispatcher = (): ExportDispatcher => (dispatcher ??= new ExportDispatcher(redisConnection as unknown as ConstructorParameters<typeof ExportDispatcher>[0]));
