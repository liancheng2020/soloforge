// The backend can refine DTOs (e.g. literal statuses and immutable records).
// Every response must still supply all fields promised to the workbench.
import type * as Config from "../../shared/contracts/configuration.js";
import type * as Task from "../../shared/contracts/task.js";
import type * as Review from "../../shared/contracts/review.js";
import type * as Roles from "../config/roleConfigTypes.js";
import type * as Tasks from "./taskService.js";
import type * as Reviews from "./reviewService.js";

import type { ReadonlyDto } from "../../shared/contracts/readonly.js";

type ResponseMatches<Contract, Actual extends ReadonlyDto<Contract>> = Actual;
export type WorkbenchContracts = [
  ResponseMatches<Config.ConnectionView, Roles.ConnectionView>,
  ResponseMatches<Config.RoleResolution, Roles.RoleConfigurationResolution>,
  ResponseMatches<Config.RoleTemplate, Roles.RoleTemplateRecord>,
  ResponseMatches<Task.TaskPreview, Awaited<ReturnType<Tasks.WorkbenchTaskService["preview"]>>>,
  ResponseMatches<Task.TaskView, Tasks.WorkbenchTaskView>,
  ResponseMatches<Task.TaskDecisionActionResult, Tasks.TaskDecisionActionResult>,
  ResponseMatches<Task.TaskCancelActionResult, Tasks.TaskCancelActionResult>,
  ResponseMatches<Task.TaskResumeActionResult, Tasks.TaskResumeActionResult>,
  ResponseMatches<Review.TaskReviewBundle, Reviews.TaskReviewBundle>,
  ResponseMatches<Review.CandidateDiffResponse, Reviews.CandidateDiffResponse>,
  ResponseMatches<Review.ControlledEvidenceResponse, Reviews.ControlledEvidenceResponse>,
];
