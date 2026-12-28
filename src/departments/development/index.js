import { FreeRoleRouter } from '../../llm/freeRoleRouter.js';
import { DevelopmentDepartment } from './department.js';
import { FreeGateway } from './llm/freeGateway.js';
import { platformHooks } from './adapters/platformAdapters.js';

/** Builds a department on the platform's existing free-provider router. */
export function createDevelopmentDepartment({ router = new FreeRoleRouter(), eventBus, budgetManager, store, checkpoint, allowGeminiFreeTier = false, ...options } = {}) {
  return new DevelopmentDepartment({ gateway: FreeGateway.fromRouter(router, { allowGeminiFreeTier }), hooks: platformHooks({ eventBus, budgetManager, checkpoint }), store, ...options });
}
export { DevelopmentDepartment, PIPELINE } from './department.js';
export { FreeGateway } from './llm/freeGateway.js';
export { tasksFromCeoPlan, constraintsFromProject } from './adapters/ceoAdapter.js';
export { platformHooks, writeToSandbox } from './adapters/platformAdapters.js';
export { FileRunStore } from './adapters/fileRunStore.js';
export { SUPPORTED, normalizeConstraints } from './core/constraints.js';
export { validateProject } from './core/validators.js';
export { ArtifactStore } from './core/artifacts.js';
export * from './core/errors.js';
