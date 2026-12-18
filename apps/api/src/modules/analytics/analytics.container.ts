import { asClass } from "awilix";
import type { AwilixContainer } from "awilix";
import { TimezoneHistoryRepositoryImpl } from "./repositories/timezone-history.repository.impl";
import { SchoolTimeZoneService } from "./services/school-timezone.service";
import { AnalyticsEntitlementsService } from "./services/analytics-entitlements.service";
import { AnalyticsAccessService } from "./services/analytics-access.service";
import { AnalyticsReadRepositoryImpl } from "./repositories/analytics-read.repository.impl";
import { AnalyticsPeriodService } from "./services/analytics-period.service";
import { AnalyticsAcademicsRepositoryImpl } from "./repositories/analytics-academics.repository.impl";
import { AnalyticsFinanceRepositoryImpl } from "./repositories/analytics-finance.repository.impl";
import { AcademicsAnalyticsUseCase } from "./usecases/academics-analytics.usecase";
import { FinanceAnalyticsUseCase } from "./usecases/finance-analytics.usecase";
import { AnalyticsExportUseCase } from "./usecases/analytics-export.usecase";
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
        analyticsAcademicsRepository:  asClass(AnalyticsAcademicsRepositoryImpl).singleton(),
        analyticsFinanceRepository:    asClass(AnalyticsFinanceRepositoryImpl).singleton(),

        getAnalyticsCapabilitiesUseCase: asClass(GetAnalyticsCapabilitiesUseCase).scoped(),
        schoolAnalyticsUseCases:         asClass(SchoolAnalyticsUseCases).scoped(),
        academicsAnalyticsUseCase:       asClass(AcademicsAnalyticsUseCase).scoped(),
        financeAnalyticsUseCase:         asClass(FinanceAnalyticsUseCase).scoped(),
        analyticsExportUseCase:          asClass(AnalyticsExportUseCase).scoped(),
        analyticsController:             asClass(AnalyticsController).scoped(),
    });
};
