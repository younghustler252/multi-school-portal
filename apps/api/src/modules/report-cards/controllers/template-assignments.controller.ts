import { Request, Response, NextFunction } from "express";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { sendSuccess } from "../../../shared/utils/api-response";
import { AssignmentDto, AssignmentParams, TemplateAssignmentsUseCases } from "../usecases/template-assignments.usecases";

export class TemplateAssignmentsController {
	constructor(private readonly d: { templateAssignmentsUseCases: TemplateAssignmentsUseCases }) {}
	private actor = (req: Request) => ({ userId: req.auth!.userId });
	list = async (req: Request, res: Response, next: NextFunction) => { try { sendSuccess(res, await this.d.templateAssignmentsUseCases.list(getAccess(req)), "Template assignments"); } catch (e) { next(e); } };
	put = async (req: Request, res: Response, next: NextFunction) => { try { sendSuccess(res, await this.d.templateAssignmentsUseCases.put(AssignmentDto.parse(req.body), req.schoolId as string, getAccess(req), this.actor(req)), "Template assigned"); } catch (e) { next(e); } };
	remove = async (req: Request, res: Response, next: NextFunction) => { try { await this.d.templateAssignmentsUseCases.remove(AssignmentParams.parse(req.params).id, req.schoolId as string, getAccess(req), this.actor(req)); sendSuccess(res, null, "Assignment removed"); } catch (e) { next(e); } };
}
