import { asClass } from "awilix";
import type { AwilixContainer } from "awilix";
import { TimezoneHistoryRepositoryImpl } from "./repositories/timezone-history.repository.impl";
import { SchoolTimeZoneService } from "./services/school-timezone.service";
import { AnalyticsEntitlementsService } from "./services/analytics-entitlements.service";
import { AnalyticsAccessService } from "./services/analytics-access.service";
import { GetAnalyticsCapabilitiesUseCase } from "./usecases/get-capabilities.usecase";
import { AnalyticsController } from "./controllers/analytics.controller";

/* Requires: the foundation container (entitlementsService, accessService) and the shared container (prismaClient). */
export const registerAnalytics = (container: AwilixContainer): void => {
    container.register({
        timezoneHistoryRepository:     asClass(TimezoneHistoryRepositoryImpl).singleton(),
        schoolTimeZoneService:         asClass(SchoolTimeZoneService).singleton(),
        analyticsEntitlementsService:  asClass(AnalyticsEntitlementsService).singleton(),
        analyticsAccessService:        asClass(AnalyticsAccessService).singleton(),

        getAnalyticsCapabilitiesUseCase: asClass(GetAnalyticsCapabilitiesUseCase).scoped(),
        analyticsController:             asClass(AnalyticsController).scoped(),
    });
};
