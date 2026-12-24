import assetsMessages from "./modules/assets.json";
import benefitsMessages from "./modules/benefits.json";
import financeMessages from "./modules/finance.json";
import hr_registerMessages from "./modules/hr-register.json";
import inventoryValuationMessages from "./modules/inventory-valuation.json";
import leaveMessages from "./modules/leave.json";
import leaveAccrualMessages from "./modules/leave-accrual.json";
import leavePromotionMessages from "./modules/leave-promotion.json";
import lotTraceMessages from "./modules/lot-trace.json";
import maintenanceMessages from "./modules/maintenance.json";
import manufacturingMessages from "./modules/manufacturing.json";
import mesMessages from "./modules/mes.json";
import nationalHolidayMessages from "./modules/national-holidays.json";
import org_masterMessages from "./modules/org-master.json";
import payrollMessages from "./modules/payroll.json";
import payScheduleMessages from "./modules/pay-schedule.json";
import payProfileMessages from "./modules/pay-profiles.json";
import performanceMessages from "./modules/performance.json";
import personnelMessages from "./modules/personnel.json";
import projectsMessages from "./modules/projects.json";
import recruitingMessages from "./modules/recruiting.json";
import retirementMessages from "./modules/retirement.json";
import salesMessages from "./modules/sales.json";
import salesReturnsCredits from "./modules/sales-returns-credits.json";
import severanceMessages from "./modules/severance.json";
import socialInsuranceMessages from "./modules/social-insurance.json";
import subcontractMessages from "./modules/subcontract.json";
import trainingMessages from "./modules/training.json";
import workCalendarMessages from "./modules/work-calendar.json";
import workRegimeMessages from "./modules/work-regimes.json";

export const businessMessages: Readonly<Record<string, string>> = {
  ...assetsMessages,
  ...benefitsMessages,
  ...financeMessages,
  ...hr_registerMessages,
  ...inventoryValuationMessages,
  ...leaveMessages,
  ...leaveAccrualMessages,
  ...leavePromotionMessages,
  ...lotTraceMessages,
  ...maintenanceMessages,
  ...manufacturingMessages,
  ...mesMessages,
  ...nationalHolidayMessages,
  ...org_masterMessages,
  ...payrollMessages,
  ...payScheduleMessages,
  ...payProfileMessages,
  ...performanceMessages,
  ...personnelMessages,
  ...projectsMessages,
  ...recruitingMessages,
  ...retirementMessages,
  ...salesMessages,
  ...salesReturnsCredits,
  ...severanceMessages,
  ...socialInsuranceMessages,
  ...subcontractMessages,
  ...trainingMessages,
  ...workCalendarMessages,
  ...workRegimeMessages,
};
