import { z } from "zod";

export const ExportParams = z.object({ id: z.string().uuid() });
export const CreateExportDto = z.object({
	termId: z.string().min(1).optional(),
	classIds: z.array(z.string().min(1)).max(500).optional(),
	all: z.boolean().optional(),
}).strict().refine(v => (v.all === true) !== (Array.isArray(v.classIds) && v.classIds.length > 0), { message: "Send either all: true or a list of classIds" });
