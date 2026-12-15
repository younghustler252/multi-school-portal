import { asClass } from "awilix";
import type { AwilixContainer } from "awilix";
import { TimezoneHistoryRepositoryImpl } from "./repositories/timezone-history.repository.impl";
import { SchoolTimeZoneService } from "./services/school-timezone.service";
import { AnalyticsEntitlementsService } from "./services/analytics-entitlements.service";
import { AnalyticsAccessService } from "./services/analytics-access.service";
import { AnalyticsReadRepositoryImpl } from "./repositories/analytics-read.repository.impl";
import { AnalyticsPeriodService } from "./services/analytics-period.service";
import { SchoolAnalyticsUseCases } from "./usecases/school-analytics.usecases";
import { GetAnalyticsCapabilitiesUseCase } from "./usecases/get-capabilities.usecase";
import { AnalyticsController } from "./controllers/analytics.controller";

/* Requires: the foundation container (entitlementsService, accessService) and the shared container (prismaClient). */
export const registerAnalytics = (container: AwilixContainer): void => {
    container.register({
        timezoneHistoryRepository:     asClass(TimezoneHistoryRepositoryImpl).singleton(),
        schoolTimeZoneService:         asClass(SchoolTimeZoneService).singleton(),
        analyticsEntitlementsService:  asClass(AnalyticsEntitlementsService).singleton(),
        analyticsAccessService:        asClass(AnalyticsAccessService).singleton(),
        analyticsPeriodService:        asClass(AnalyticsPeriodService).singleton(),
        analyticsReadRepository:       asClass(AnalyticsReadRepositoryImpl).singleton(),

        getAnalyticsCapabilitiesUseCase: asClass(GetAnalyticsCapabilitiesUseCase).scoped(),
        schoolAnalyticsUseCases:         asClass(SchoolAnalyticsUseCases).scoped(),
        analyticsController:             asClass(AnalyticsController).scoped(),
    });
};
