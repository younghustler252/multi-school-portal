import { API } from "@/lib/api/api-client";
import { ApiResponse, PaginationMeta } from "@/types/api-response";
import { MyChildResponseData, MyChildrenParams } from "../types/guardian-portal.types";

export interface PaginatedResponse<T> {
	data: T[];
	meta: PaginationMeta;
}

export const guardianPortalApi = {

	getMyChildren: (): Promise<ApiResponse<MyChildResponseData[]>> =>
		API.get("/guardians/me/children"),


};