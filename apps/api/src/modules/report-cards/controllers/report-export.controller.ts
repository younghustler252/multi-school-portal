import { Request, Response, NextFunction } from "express";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { sendSuccess } from "../../../shared/utils/api-response";
import type { ReportExportService } from "../services/report-export.service";
import { CreateExportDto, ExportParams } from "../dtos/report-export.dto";

/* BULK EXPORT ENDPOINTS (W5). The acting person comes only from the verified session. */
export class ReportExportController {
	constructor(private readonly d: { reportExportService: ReportExportService }) {}
	create = async (req: Request, res: Response, next: NextFunction) => {
		try {
			const body = CreateExportDto.parse(req.body);
			const r = await this.d.reportExportService.create({ schoolId: req.schoolId as string, tenantSchema: req.tenantSchema as string, access: getAccess(req), termId: body.termId, classIds: body.classIds, all: body.all });
			sendSuccess(res.status(202), r, "Your export is being prepared");
		} catch (e) { next(e); }
	};
	status = async (req: Request, res: Response, next: NextFunction) => {
		try { sendSuccess(res, await this.d.reportExportService.status(ExportParams.parse(req.params).id, getAccess(req)), "Export status"); } catch (e) { next(e); }
	};
	download = async (req: Request, res: Response, next: NextFunction) => {
		try { sendSuccess(res, await this.d.reportExportService.download(ExportParams.parse(req.params).id, getAccess(req)), "Your export is ready to download"); } catch (e) { next(e); }
	};
	retry = async (req: Request, res: Response, next: NextFunction) => {
		try { sendSuccess(res.status(202), await this.d.reportExportService.retry(ExportParams.parse(req.params).id, getAccess(req), req.tenantSchema as string, req.schoolId as string), "The failed classes are being prepared again"); } catch (e) { next(e); }
	};
}
