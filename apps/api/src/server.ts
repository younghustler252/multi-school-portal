import app from "./app";
import { env } from "./config/env";
import { assertReportPdfControls, reportPdfControls } from "./modules/report-cards/services/report-pdf-controls";
import { initContainer, disposeContainer } from "./container";
import { initSentry } from "./infrastructure/monitoring/sentry";


const PORT = env.PORT || 5000;

const server = app.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📦 Environment: ${env.NODE_ENV}`);
});

initSentry("api");
assertReportPdfControls(reportPdfControls(), process.env.NODE_ENV === "production");
initContainer();
// Graceful shutdown — finish existing requests before closing
const shutdown = (signal: string) => {
    console.log(`\n${signal} received. Shutting down gracefully...`);
    server.close(async () => {
        await disposeContainer();  
        console.log("✅ HTTP server closed");
        process.exit(0);
    });

    // Force kill if shutdown takes too long
    setTimeout(() => {
        console.error("❌ Forced shutdown after timeout");
        process.exit(1);
    }, 10000);
};

process.on("SIGTERM", () => shutdown("SIGTERM")); 
process.on("SIGINT", () => shutdown("SIGINT"));   

process.on("uncaughtException", (err) => {
    console.error("🔥 Uncaught Exception:", err);
    process.exit(1);
});

process.on("unhandledRejection", (err) => {
    console.error("⚠️ Unhandled Rejection:", err);
    shutdown("unhandledRejection");
});