import { registerArtifactRoutes } from "./artifacts.ts";
import {
  attachmentBytes,
  mediaType,
  type App,
  type AppDeps,
  type RouteServices,
} from "./context.ts";
import { registerDeliveryRoutes } from "./delivery.ts";
import { registerEnvironmentRoutes } from "./environment.ts";
import { registerEventRoutes } from "./events.ts";
import { createLoginState } from "./login-state.ts";
import { registerOperationRoutes } from "./operations.ts";
import { createQuotaResets } from "./quota-resets.ts";
import { registerPreviewRoutes } from "./preview.ts";
import { registerProjectRoutes } from "./projects.ts";
import { registerSessionRoutes } from "./sessions.ts";
import { registerSettingsRoutes } from "./settings.ts";
import { registerWorkerRoutes } from "./worker.ts";

export { attachmentBytes, mediaType, type RouteServices };

export function registerRoutes(app: App, services: RouteServices) {
  const deps: AppDeps = {
    ...services,
    logins: createLoginState(services.store),
    quotaResets: createQuotaResets(
      services.store,
      services.domain,
      services.gateway,
    ),
  };
  registerEventRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerOperationRoutes(app, deps);
  registerSessionRoutes(app, deps);
  registerEnvironmentRoutes(app, deps);
  registerArtifactRoutes(app, deps);
  registerDeliveryRoutes(app, deps);
  registerPreviewRoutes(app, deps);
  registerSettingsRoutes(app, deps);
  registerWorkerRoutes(app, deps);
}
