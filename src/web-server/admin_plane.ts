import express from 'express';
import type { Router } from 'express';

import type { ElCapitanMappingController } from './admin/el_capitan_mapping.controller.js';
import type { McpEgressOriginController } from './admin/mcp_egress_origin.controller.js';
import type { TenantAdminController } from './admin/tenant_admin.controller.js';
import { ErrorHandler } from './middlewares/error_handler.js';
import type { OperatorAuth } from './middlewares/operator_auth.js';

interface AdminControllers {
  tenants: TenantAdminController;
  mappings: ElCapitanMappingController;
  origins: McpEgressOriginController;
}

/** Deployment administration. Only operator keys authenticate here, and they authenticate nowhere else. */
export class AdminPlane {
  constructor(private readonly auth: OperatorAuth, private readonly controllers: AdminControllers) {}

  registerRoutes(): Router {
    const { tenants, mappings, origins } = this.controllers;
    const router = express.Router();
    router.use(this.auth.authenticate.bind(this.auth));
    router.use(express.json({ limit: '256kb' }));
    router.use('/tenants/:id/el-capitan-mapping', mappings.registerRoutes());
    router.use('/tenants', tenants.registerRoutes());
    router.use('/mcp-egress-origins', origins.registerRoutes());
    // An unknown admin path ends here and never reaches tenant authentication.
    router.use(ErrorHandler.notFound);
    return router;
  }
}
