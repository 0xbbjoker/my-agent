import { Service, IAgentRuntime } from '@elizaos/core';
import { CodeContext, MilvusVectorDatabase, AstCodeSplitter } from '@zilliz/code-context-core';
import { createHash } from 'crypto';
import path from 'path';
import fs from 'fs';

export interface IndexingResult {
  path: string;
  collectionName: string;
  stats: {
    totalFiles: number;
    indexedFiles: number;
    totalChunks: number;
    errors?: string[];
  };
}

export interface SearchResult {
  path: string;
  content: string;
  score: number;
  startLine: number;
  endLine: number;
}

export class CodeContextService extends Service {
  static readonly serviceType = 'code-context';
  capabilityDescription = 'Code indexing and semantic search service';
  private contexts: Map<string, CodeContext> = new Map();
  private collections: Map<string, string> = new Map(); // path -> collection name
  private isInitialized: boolean = false;
  private milvusAddress: string = 'localhost:19530';
  private milvusToken?: string;
  private mainCodebasePath?: string;
  private autoIndex: boolean = true; // Flag to control auto-indexing on startup
  private isIndexed: boolean = false;
  private indexingPromise?: Promise<void>;

  constructor(runtime?: IAgentRuntime) {
    super(runtime);
  }

  static async start(runtime: IAgentRuntime): Promise<CodeContextService> {
    const service = new CodeContextService(runtime);
    await service.initialize(runtime);

    // Load initial codebase if auto-indexing is enabled
    if (service.autoIndex && service.mainCodebasePath) {
      console.log('CodeContextService: AUTO_INDEX_CODEBASE is enabled. Loading codebase...');
      service.loadInitialCodebase().catch((error) => {
        console.error('CodeContextService: Error during initial codebase loading:', error);
      });
    } else {
      console.log('CodeContextService: Auto-indexing disabled or no codebase path configured');
    }

    return service;
  }

  async initialize(runtime: IAgentRuntime): Promise<void> {
    console.log('CodeContextService: Initializing...');
    // Ensure OPENAI_API_KEY is available (code-context-core will use it internally)
    const openaiKey = runtime.getSetting('OPENAI_API_KEY');
    if (!openaiKey) {
      throw new Error('OPENAI_API_KEY is required for code context service');
    }

    console.log('CodeContextService: OPENAI_API_KEY is available');

    this.milvusAddress = runtime.getSetting('MILVUS_ADDRESS') || 'http://192.168.1.131:19530';
    this.milvusToken = runtime.getSetting('MILVUS_TOKEN');

    console.log('CodeContextService: MILVUS_ADDRESS is available');

    // Check if auto-indexing is enabled (default: true)
    const autoIndexSetting = runtime.getSetting('AUTO_INDEX_CODEBASE');
    this.autoIndex = autoIndexSetting !== 'false' && autoIndexSetting !== false;

    // Get the codebase path to index
    const codebasePath = runtime.getSetting('CODEBASE_PATH');

    console.log('CodeContextService: CODEBASE_PATH is available', codebasePath);

    if (codebasePath) {
      this.mainCodebasePath = path.resolve(codebasePath);
      console.log(`CodeContextService: Will index codebase at ${this.mainCodebasePath}`);
      console.log(
        'CodeContextService: Codebase indexing will be performed on first search (lazy loading)'
      );
    } else {
      console.log('CodeContextService: No CODEBASE_PATH configured, skipping initial indexing');
    }

    // Set initialized flag BEFORE any operations that might check it
    this.isInitialized = true;
    console.log('CodeContextService initialized successfully');
  }

  private getCollectionName(codebasePath: string): string {
    // Create a unique collection name for each codebase path
    const hash = createHash('sha256').update(codebasePath).digest('hex').substring(0, 16);
    return `code_${hash}`;
  }

  private async getOrCreateContext(codebasePath: string): Promise<CodeContext> {
    if (!this.isInitialized) {
      throw new Error('Service not initialized');
    }

    const normalizedPath = path.resolve(codebasePath);

    // Check if we already have a context for this path
    if (this.contexts.has(normalizedPath)) {
      return this.contexts.get(normalizedPath)!;
    }

    // Create new context
    const collectionName = this.getCollectionName(normalizedPath);

    // Initialize vector database
    const vectorDatabase = new MilvusVectorDatabase({
      address: this.milvusAddress,
      ...(this.milvusToken && { token: this.milvusToken }),
    });

    // Initialize code splitter (AST-based for better code understanding)
    const codeSplitter = new AstCodeSplitter(2500, 300);

    // Create CodeContext
    const context = new CodeContext({
      vectorDatabase,
      codeSplitter,
      // Let the library use its defaults - don't override unless we need to add custom patterns
      // The library already has good defaults for supportedExtensions and ignorePatterns
    });

    // Store context and collection mapping
    this.contexts.set(normalizedPath, context);
    this.collections.set(normalizedPath, collectionName);

    return context;
  }

  async indexCodebase(codebasePath: string): Promise<IndexingResult> {
    const normalizedPath = path.resolve(codebasePath);
    const context = await this.getOrCreateContext(normalizedPath);

    try {
      console.log(`📖 Starting to index codebase at: ${normalizedPath}`);

      // Check if index already exists
      const hasExistingIndex = await context.hasIndex(normalizedPath);
      if (hasExistingIndex) {
        console.log('📊 Existing index found, checking for changes...');

        // Use reindexByChange to check for changes
        const changes = await context.reindexByChange(normalizedPath);

        if (changes.added === 0 && changes.removed === 0 && changes.modified === 0) {
          console.log('✅ No changes detected. Codebase is already up-to-date.');

          // Get stats from the existing index
          const collectionName = this.collections.get(normalizedPath);
          if (collectionName) {
            // Return cached stats or minimal stats
            return {
              path: normalizedPath,
              collectionName,
              stats: {
                totalFiles: 0, // We don't track this in sync
                indexedFiles: 0, // Would need to query the collection
                totalChunks: 0, // Would need to query the collection
              },
            };
          }
        } else {
          console.log(
            `🔄 Changes detected - Added: ${changes.added}, Modified: ${changes.modified}, Removed: ${changes.removed}`
          );
          console.log('📊 Sync completed. Index is now up-to-date.');

          return {
            path: normalizedPath,
            collectionName: this.collections.get(normalizedPath)!,
            stats: {
              totalFiles: changes.added + changes.modified,
              indexedFiles: changes.added + changes.modified,
              totalChunks: 0, // We don't get chunk count from sync
            },
          };
        }
      }

      // Temporarily rename .npmignore if it has problematic patterns
      const npmIgnorePath = path.join(normalizedPath, '.npmignore');
      const npmIgnoreTempPath = path.join(normalizedPath, '.npmignore.tmp');
      let renamedNpmIgnore = false;

      try {
        if (fs.existsSync(npmIgnorePath)) {
          const content = fs.readFileSync(npmIgnorePath, 'utf-8');
          if (content.includes('*')) {
            console.log('⚠️  Temporarily renaming .npmignore to prevent source file exclusion');
            fs.renameSync(npmIgnorePath, npmIgnoreTempPath);
            renamedNpmIgnore = true;
          }
        }
      } catch (error) {
        console.warn('Could not check/rename .npmignore:', error);
      }

      // Start indexing with progress tracking
      console.log('🔍 Scanning files and generating embeddings...');
      console.log(`📂 Looking for code files in: ${normalizedPath}`);
      const startTime = Date.now();

      try {
        const stats = await context.indexCodebase(normalizedPath);

        const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(2);
        console.log(`📊 Indexing complete in ${elapsedTime}s`);
        console.log(`   - Files indexed: ${stats.indexedFiles}`);
        console.log(`   - Code chunks created: ${stats.totalChunks}`);

        if (stats.indexedFiles > 0) {
          console.log(
            `   - Average chunks per file: ${(stats.totalChunks / stats.indexedFiles).toFixed(1)}`
          );
        } else {
          console.log('   ⚠️  No files were indexed. Check if:');
          console.log(
            '      1. The directory contains supported file types (.ts, .js, .tsx, .jsx, etc.)'
          );
          console.log('      2. Files are not being excluded by ignore patterns');
          console.log('      3. The path is correct and accessible');
        }

        // Restore .npmignore
        if (renamedNpmIgnore) {
          try {
            fs.renameSync(npmIgnoreTempPath, npmIgnorePath);
            console.log('✅ Restored .npmignore');
          } catch (error) {
            console.error('Could not restore .npmignore:', error);
          }
        }

        return {
          path: normalizedPath,
          collectionName: this.collections.get(normalizedPath)!,
          stats: {
            totalFiles: stats.indexedFiles, // code-context-core doesn't provide totalFiles
            indexedFiles: stats.indexedFiles,
            totalChunks: stats.totalChunks,
          },
        };
      } catch (error) {
        // Make sure to restore .npmignore even on error
        if (renamedNpmIgnore) {
          try {
            fs.renameSync(npmIgnoreTempPath, npmIgnorePath);
          } catch (restoreError) {
            console.error('Could not restore .npmignore:', restoreError);
          }
        }
        throw error;
      }
    } catch (error) {
      console.error('❌ Error indexing codebase:', error);
      throw error;
    }
  }

  async searchCode(
    codebasePath: string,
    query: string,
    limit: number = 10,
    minScore: number = 0.3
  ): Promise<SearchResult[]> {
    const normalizedPath = path.resolve(codebasePath);
    const context = await this.getOrCreateContext(normalizedPath);

    try {
      // Check if the codebase has been indexed
      const hasIndex = await context.hasIndex(normalizedPath);

      if (!hasIndex) {
        console.warn(`⚠️  No index found for ${normalizedPath}. Please run indexCodebase() first.`);
        return [];
      }

      console.log(`🔎 Searching for: "${query}"`);
      const startTime = Date.now();

      const results = await context.semanticSearch(normalizedPath, query, limit);

      const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(2);
      console.log(`⏱️  Search completed in ${elapsedTime}s`);

      // Filter by minimum score and format results
      const filteredResults = results
        .filter((result) => result.score >= minScore)
        .map((result) => ({
          path: result.relativePath,
          content: result.content,
          score: result.score,
          startLine: result.startLine,
          endLine: result.endLine,
        }));

      console.log(`📋 Found ${filteredResults.length} relevant results (min score: ${minScore})`);

      return filteredResults;
    } catch (error) {
      console.error('❌ Error searching code:', error);
      throw error;
    }
  }

  async clearIndex(codebasePath: string): Promise<void> {
    const normalizedPath = path.resolve(codebasePath);

    // Remove context
    this.contexts.delete(normalizedPath);

    // Get collection name
    const collectionName = this.collections.get(normalizedPath);
    if (collectionName) {
      // TODO: Drop collection from Milvus if needed
      this.collections.delete(normalizedPath);
    }

    // Reset indexing state if clearing the main codebase
    if (normalizedPath === this.mainCodebasePath) {
      this.isIndexed = false;
      this.indexingPromise = undefined;
    }
  }

  async getIndexedCodebases(): Promise<string[]> {
    return Array.from(this.collections.keys());
  }

  getMainCodebasePath(): string | undefined {
    return this.mainCodebasePath;
  }

  /**
   * Load the initial codebase on startup
   * Similar to loadInitialDocuments in knowledge plugin
   */
  private async loadInitialCodebase(): Promise<void> {
    console.log(
      `CodeContextService: Checking for codebase to index on startup for agent ${this.runtime?.agentId}`
    );

    if (!this.mainCodebasePath) {
      console.log('CodeContextService: No main codebase path configured');
      return;
    }

    // If already indexed or indexing is in progress, return
    if (this.isIndexed) {
      console.log('CodeContextService: Codebase already indexed');
      return;
    }

    try {
      console.log('CodeContextService: Starting initial codebase indexing...');
      console.log(`CodeContextService: Indexing path: ${this.mainCodebasePath}`);

      const startTime = Date.now();
      const result = await this.indexCodebase(this.mainCodebasePath);
      const elapsedTime = ((Date.now() - startTime) / 1000).toFixed(2);

      console.log(
        `CodeContextService: Initial indexing complete in ${elapsedTime}s - ${result.stats.indexedFiles} files indexed, ${result.stats.totalChunks} chunks created`
      );
      this.isIndexed = true;

      if (result.stats.errors && result.stats.errors.length > 0) {
        console.warn(
          `CodeContextService: Indexing completed with ${result.stats.errors.length} errors`
        );
      }
    } catch (error) {
      console.error(
        `CodeContextService: Error loading codebase on startup for agent ${this.runtime?.agentId}:`,
        error
      );
      // Don't throw - allow the service to continue even if initial indexing fails
    }
  }

  /**
   * Manually trigger indexing of the main codebase
   * Useful when auto-indexing is disabled or when you want to re-index
   */
  async indexMainCodebase(): Promise<IndexingResult | null> {
    if (!this.mainCodebasePath) {
      console.log('CodeContextService: No main codebase path configured');
      return null;
    }

    try {
      console.log(`CodeContextService: Manually indexing codebase at ${this.mainCodebasePath}`);
      const result = await this.indexCodebase(this.mainCodebasePath);
      console.log(
        `CodeContextService: Manual indexing complete - ${result.stats.indexedFiles} files, ${result.stats.totalChunks} chunks`
      );
      return result;
    } catch (error) {
      console.error('CodeContextService: Failed to manually index codebase:', error);
      throw error;
    }
  }

  /**
   * Sync a codebase to update only changed files
   * More efficient than full re-indexing for large codebases
   */
  async syncCodebase(
    codebasePath?: string
  ): Promise<{ added: number; removed: number; modified: number } | null> {
    const pathToSync = codebasePath ? path.resolve(codebasePath) : this.mainCodebasePath;
    if (!pathToSync) {
      console.log('CodeContextService: No codebase path provided for sync');
      return null;
    }

    try {
      const context = await this.getOrCreateContext(pathToSync);

      // Check if index exists
      const hasIndex = await context.hasIndex(pathToSync);
      if (!hasIndex) {
        console.log(
          `CodeContextService: No existing index found for ${pathToSync}. Use indexCodebase() first.`
        );
        return null;
      }

      console.log(`CodeContextService: Syncing codebase at ${pathToSync}`);
      const changes = await context.reindexByChange(pathToSync);

      if (changes.added === 0 && changes.removed === 0 && changes.modified === 0) {
        console.log('CodeContextService: No changes detected during sync');
      } else {
        console.log(
          `CodeContextService: Sync complete - Added: ${changes.added}, Modified: ${changes.modified}, Removed: ${changes.removed}`
        );
      }

      return changes;
    } catch (error) {
      console.error('CodeContextService: Failed to sync codebase:', error);
      throw error;
    }
  }

  /**
   * Force a full re-index of a codebase
   * This will clear the existing index and re-index from scratch
   */
  async forceReindex(codebasePath?: string): Promise<IndexingResult | null> {
    const pathToReindex = codebasePath ? path.resolve(codebasePath) : this.mainCodebasePath;
    if (!pathToReindex) {
      console.log('CodeContextService: No codebase path provided for re-indexing');
      return null;
    }

    try {
      const context = await this.getOrCreateContext(pathToReindex);

      // Check if index exists and clear it
      const hasIndex = await context.hasIndex(pathToReindex);
      if (hasIndex) {
        console.log(`CodeContextService: Clearing existing index for ${pathToReindex}`);
        await context.clearIndex(pathToReindex);
      }

      // Now perform a full re-index
      console.log(`CodeContextService: Starting full re-index of ${pathToReindex}`);
      const result = await this.indexCodebase(pathToReindex);

      console.log(
        `CodeContextService: Full re-index complete - ${result.stats.indexedFiles} files, ${result.stats.totalChunks} chunks`
      );

      return result;
    } catch (error) {
      console.error('CodeContextService: Failed to force re-index:', error);
      throw error;
    }
  }

  /**
   * Check if a codebase has been indexed
   */
  async isCodebaseIndexed(codebasePath?: string): Promise<boolean> {
    const pathToCheck = codebasePath ? path.resolve(codebasePath) : this.mainCodebasePath;
    if (!pathToCheck) {
      return false;
    }

    try {
      const context = await this.getOrCreateContext(pathToCheck);
      return await context.hasIndex(pathToCheck);
    } catch (error) {
      console.error('CodeContextService: Error checking index status:', error);
      return false;
    }
  }

  /**
   * Extract code patterns from file content
   */
  extractCodePatterns(content: string): {
    imports: string[];
    exports: string[];
    functions: string[];
    classes: string[];
    interfaces: string[];
    types: string[];
  } {
    // Extract imports
    const imports: string[] = [];
    const importMatches = content.matchAll(
      /(?:import|require)\s*(?:\{[^}]*\}|\*\s*as\s*\w+|\w+)?\s*(?:from)?\s*['"]([^'"]+)['"]/g
    );
    for (const match of importMatches) {
      imports.push(match[1]);
    }

    // Extract exports
    const exports = (
      content.match(
        /export\s+(?:default\s+)?(?:class|function|const|let|var|interface|type)?\s*(\w+)/g
      ) || []
    )
      .map((m) => m.match(/(\w+)$/)?.[1])
      .filter(Boolean) as string[];

    // Extract functions
    const functions = (
      content.match(/(?:function|const|let|var)\s+(\w+)\s*(?:=\s*)?(?:async\s*)?\(/g) || []
    )
      .map((m) => m.match(/(\w+)\s*(?:=|$)/)?.[1])
      .filter(Boolean) as string[];

    // Extract classes
    const classes = (content.match(/class\s+(\w+)/g) || []).map((m) => m.replace('class ', ''));

    // Extract interfaces (TypeScript)
    const interfaces = (content.match(/interface\s+(\w+)/g) || []).map((m) =>
      m.replace('interface ', '')
    );

    // Extract type aliases (TypeScript)
    const types = (content.match(/type\s+(\w+)\s*=/g) || []).map((m) =>
      m.replace(/type\s+(\w+)\s*=/, '$1')
    );

    return {
      imports: [...new Set(imports)],
      exports,
      functions,
      classes,
      interfaces,
      types,
    };
  }

  /**
   * Read the full content of a file from the codebase
   * Useful for getting full context after a code search
   *
   * @param filePath - Relative path from the codebase root (as returned by searchCode)
   * @param codebasePath - Optional codebase path, defaults to main codebase
   * @param highlightLines - Optional line numbers to highlight in the output
   * @returns Object with file content and metadata
   */
  async readFile(
    filePath: string,
    codebasePath?: string,
    highlightLines?: { start: number; end: number }
  ): Promise<{
    path: string;
    content: string;
    lines: string[];
    totalLines: number;
    highlightedContent?: string;
    patterns?: {
      imports: string[];
      exports: string[];
      functions: string[];
      classes: string[];
      interfaces: string[];
      types: string[];
    };
  }> {
    const basePath = codebasePath ? path.resolve(codebasePath) : this.mainCodebasePath;
    if (!basePath) {
      throw new Error('No codebase path available');
    }

    // Construct full file path
    const fullPath = path.join(basePath, filePath);

    try {
      // Check if file exists
      if (!fs.existsSync(fullPath)) {
        throw new Error(`File not found: ${filePath}`);
      }

      // Read file content
      const content = fs.readFileSync(fullPath, 'utf-8');
      const lines = content.split('\n');

      let highlightedContent: string | undefined;

      // If highlight lines are provided, create a highlighted version
      if (highlightLines) {
        const highlightedLines = lines.map((line, index) => {
          const lineNumber = index + 1;
          const isHighlighted =
            lineNumber >= highlightLines.start && lineNumber <= highlightLines.end;

          if (isHighlighted) {
            return `>>> ${lineNumber.toString().padStart(4, ' ')}: ${line}`;
          } else {
            return `    ${lineNumber.toString().padStart(4, ' ')}: ${line}`;
          }
        });

        highlightedContent = highlightedLines.join('\n');
      }

      // Extract code patterns
      const patterns = this.extractCodePatterns(content);

      return {
        path: filePath,
        content,
        lines,
        totalLines: lines.length,
        highlightedContent,
        patterns,
      };
    } catch (error) {
      console.error(`CodeContextService: Error reading file ${filePath}:`, error);
      throw error;
    }
  }

  // Service type is defined as static property above

  static async stop(runtime: IAgentRuntime): Promise<void> {
    const service = runtime.getService<CodeContextService>(CodeContextService.serviceType);
    if (service) {
      await service.stop();
    }
  }

  async stop(): Promise<void> {
    // Clean up contexts
    this.contexts.clear();
    this.collections.clear();
    this.isInitialized = false;
    this.isIndexed = false;
    this.indexingPromise = undefined;
  }
}
