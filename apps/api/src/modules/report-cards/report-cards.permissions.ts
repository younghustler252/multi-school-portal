/*
| REPORT CARD PERMISSION KEYS
| report_cards.view             read report cards. Scope ALL; BRANCH = the cards of classes in your branches; ASSIGNED = the cards of the classes you LEAD (class teacher); OWN = a student's own or a
|                               guardian's children's, and ONLY once published.
| report_cards.generate         build or rebuild draft cards for a class and write the teacher's remark. Scope ALL, or ASSIGNED = the class teacher.
| report_cards.principal_remark write the principal's remark (ALL).
| report_cards.publish          publish cards (tells guardians) and take them back to draft with a reason (ALL, sensitive).
| report_cards.publish_incomplete publish a card although some subjects are not published yet (ALL, sensitive). Needs report_cards.publish as well; the
|                               override is explicit (allowMissing) and written to the audit log with the subjects that were missing.
| report_cards.review           claim, approve or return a submitted report card revision, and return an approved one that is not released yet. ALL only: review is school-wide in R2.3
|                               (PD-12), so there is no BRANCH or ASSIGNED meaning. Must be listed on a role: a School Admin's blanket access does not carry it (PD-1). Sensitive. Default: Principal.
| report_cards.review_manage    reassign a revision under review to another eligible reviewer, with a reason. ALL only. Never implied by report_cards.review or by blanket access. Sensitive. Default: Principal.
| report_cards.export           export several classes, or the whole school, as one ZIP of per-class PDFs (W5). ALL or BRANCH. Sensitive. NOT in any default role template: School Admin's blanket access covers it, others
|                               (a teacher, say) only when a role is explicitly given it. Parents and students never hold it. Needs the plan feature report_cards.pdf.
| report_cards.templates.manage assign a report card template to a branch, level or class (W6). ALL. Sensitive. The school-wide default stays with school_settings.manage.
| The PDF is part of report_cards.view (and needs the plan feature report_cards.pdf).
*/
export const REPORT_CARD_PERMISSIONS = [
    { key: "report_cards.view",             realm: "SCHOOL", module: "report_cards", scopes: ["ALL", "BRANCH", "ASSIGNED", "OWN"], personas: ["STAFF", "STUDENT", "GUARDIAN"], label: "View report cards" },
    { key: "report_cards.generate",         realm: "SCHOOL", module: "report_cards", scopes: ["ALL", "ASSIGNED"], personas: ["STAFF"], label: "Generate report cards and write teacher remarks" },
    { key: "report_cards.principal_remark", realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Write the principal's remark" },
    { key: "report_cards.publish",          realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Publish report cards or take them back", isSensitive: true },
    { key: "report_cards.publish_incomplete", realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Publish report cards with unpublished subjects", isSensitive: true },
    { key: "report_cards.review",          realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Review report cards (claim, approve or return)", isSensitive: true },
    { key: "report_cards.review_manage",   realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Reassign report card reviews", isSensitive: true },
    { key: "report_cards.export",          realm: "SCHOOL", module: "report_cards", scopes: ["ALL", "BRANCH"], personas: ["STAFF"], label: "Export report cards in bulk (ZIP of class PDFs)", isSensitive: true },
    { key: "report_cards.templates.manage", realm: "SCHOOL", module: "report_cards", scopes: ["ALL"], personas: ["STAFF"], label: "Assign report card templates to branches, levels or classes", isSensitive: true },
] as const;
