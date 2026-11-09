import type { Express } from "express";
import { api } from "@shared/routes";
import { RETAIL_JOB_CODES } from "@shared/schema";
import { storage } from "../storage";
import { requireAuth, userHasFeature } from "../middleware";
import { filterEmployeesByLocationScope } from "../access-control";

export function registerEmployeeListRoute(app: Express) {
  app.get(api.employees.list.path, requireAuth, async (req, res) => {
    const user = req.session.user!;
    // Preserve the viewer's reduced response. Other roles without directory
    // access may read this same safe roster when they can view the schedule.
    const fullAccess = user.role !== "viewer" && await userHasFeature(user, "employees.view");
    if (!fullAccess && !(await userHasFeature(user, "schedule.view"))) {
      return res.status(403).json({ message: "Access denied" });
    }

    const canSeeInactive = fullAccess && await userHasFeature(user, "employees.edit");
    const showInactive = req.query.showInactive === "true" && canSeeInactive;
    let employees = (await storage.getEmployees()).filter(emp =>
      showInactive ? !emp.isActive : emp.isActive,
    );
    if (req.query.retailOnly === "true") {
      employees = employees.filter(emp =>
        RETAIL_JOB_CODES.some(code => emp.jobTitle.toUpperCase().includes(code)),
      );
    }
    employees = await filterEmployeesByLocationScope(user, employees);
    if (fullAccess) return res.json(employees);

    // Explicit allowlist, never spread employee records into this response.
    return res.json(employees.filter(emp => !emp.isHiddenFromSchedule).map(emp => ({
      id: emp.id,
      name: emp.name,
      jobTitle: emp.jobTitle,
      location: emp.location,
      employmentType: emp.employmentType,
      maxWeeklyHours: emp.maxWeeklyHours,
      isActive: emp.isActive,
      isHiddenFromSchedule: emp.isHiddenFromSchedule,
      color: emp.color,
      email: "",
      ukgEmployeeId: null,
      hireDate: null,
      preferredDaysPerWeek: emp.preferredDaysPerWeek,
      nonWorkingDays: emp.nonWorkingDays,
    })));
  });
}
