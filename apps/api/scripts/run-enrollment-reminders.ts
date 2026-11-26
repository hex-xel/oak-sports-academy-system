import {runEnrollmentReminderJob} from "../src/workers/enrollment-reminders.js";
// Preserve the owner-run development command while hosting uses the compiled entry point.
void runEnrollmentReminderJob().catch(()=>{
 console.error("Enrollment reminder batch failed. Check worker configuration and database migration.");process.exitCode=1;
});
