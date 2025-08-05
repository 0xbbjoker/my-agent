import { IAgentRuntime, logger } from '@elizaos/core';
import * as fs from 'fs';
import * as path from 'path';
import { CodeContextService, IndexingResult } from './service';

/**
 * Get the codebase path from runtime settings, environment, or default to current directory
 */
export function getCodebasePath(runtime: IAgentRuntime): string | undefined {
  // Priority: runtime setting > environment variable > current directory
  const codebasePath = runtime.getSetting('CODEBASE_PATH') || process.env.CODEBASE_PATH;

  if (!codebasePath) {
    logger.info('No CODEBASE_PATH configured. To enable code context:');
    logger.info('1. Set CODEBASE_PATH in agent settings');
    logger.info('2. Or set CODEBASE_PATH environment variable');
    return undefined;
  }

  const resolvedPath = path.resolve(codebasePath);

  if (!fs.existsSync(resolvedPath)) {
    logger.warn(`Codebase path does not exist: ${resolvedPath}`);
    logger.warn('Please create the directory or update CODEBASE_PATH');
    return undefined;
  }

  return resolvedPath;
}

/**
 * Load and index a codebase for the code context service
 * This can be called manually when auto-indexing is disabled or for re-indexing
 */
export async function loadCodebaseFromPath(
  runtime: IAgentRuntime,
  codebasePath?: string
): Promise<IndexingResult | null> {
  const service = runtime.getService<CodeContextService>(CodeContextService.serviceType);

  if (!service) {
    logger.error('CodeContextService not found. Make sure the plugin is loaded.');
    return null;
  }

  // Use provided path or get from settings
  const pathToIndex = codebasePath || getCodebasePath(runtime);

  if (!pathToIndex) {
    return null;
  }

  try {
    logger.info(`Loading codebase from: ${pathToIndex}`);

    // Check if already indexed
    const isIndexed = await service.isCodebaseIndexed(pathToIndex);
    if (isIndexed) {
      logger.info('Codebase already indexed. Re-indexing...');
    }

    // Index the codebase
    const result = await service.indexCodebase(pathToIndex);

    logger.info(
      `Codebase indexing complete: ${result.stats.indexedFiles} files indexed, ` +
        `${result.stats.totalChunks} chunks created`
    );

    if (result.stats.errors && result.stats.errors.length > 0) {
      logger.warn(`Indexing completed with ${result.stats.errors.length} errors`);
      result.stats.errors.forEach((error) => logger.error(error));
    }

    return result;
  } catch (error) {
    logger.error('Failed to index codebase:', error);
    throw error;
  }
}

/**
 * Check if the main codebase is indexed
 */
export async function isMainCodebaseIndexed(runtime: IAgentRuntime): Promise<boolean> {
  const service = runtime.getService<CodeContextService>(CodeContextService.serviceType);

  if (!service) {
    return false;
  }

  return service.isCodebaseIndexed();
}

/**
 * Get a list of all indexed codebases
 */
export async function getIndexedCodebases(runtime: IAgentRuntime): Promise<string[]> {
  const service = runtime.getService<CodeContextService>(CodeContextService.serviceType);

  if (!service) {
    return [];
  }

  return service.getIndexedCodebases();
}

/**
 * Clear the index for a specific codebase
 */
export async function clearCodebaseIndex(
  runtime: IAgentRuntime,
  codebasePath: string
): Promise<void> {
  const service = runtime.getService<CodeContextService>(CodeContextService.serviceType);

  if (!service) {
    throw new Error('CodeContextService not found');
  }

  await service.clearIndex(codebasePath);
  logger.info(`Cleared index for codebase: ${codebasePath}`);
}
