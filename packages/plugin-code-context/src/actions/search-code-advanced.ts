import {
  Action,
  ActionResult,
  IAgentRuntime,
  Memory,
  State,
  HandlerCallback,
  ModelType,
  parseKeyValueXml,
} from '@elizaos/core';
import { CodeContextService } from '../service';
import path from 'path';

export const searchCodeAdvancedAction: Action = {
  name: 'SEARCH_CODE_ADVANCED',
  description:
    'Advanced code search with deep analysis and cross-file relationships. Performs comprehensive code analysis including dependency tracking, call graphs, and architectural patterns. Best for complex questions about system architecture, code flow analysis, and understanding interconnected components. Returns extensive results with full context, reads multiple related files, and provides detailed architectural insights.',
  validate: async (runtime: IAgentRuntime, message: Memory): Promise<boolean> => {
    const service = runtime.getService<CodeContextService>('code-context');
    if (!service) {
      return false;
    }

    const indexes = await service.getIndexedCodebases();
    return indexes.length > 0;
  },

  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state?: State,
    options?: any,
    callback?: HandlerCallback
  ): Promise<ActionResult> => {
    try {
      const service = runtime.getService<CodeContextService>('code-context');
      if (!service) {
        throw new Error('Code context service not available');
      }

      state = await runtime.composeState(message, ['KNOWLEDGE', 'CODE_CONTEXT']);

      const userQuery = message.content.text || '';

      // Get knowledge context if available
      const knowledgeContext = state?.knowledge || '';

      // Get code context for better search understanding
      const codeContext = state?.codeContext || '';

      // Get the most recently indexed codebase
      const indexes = await service.getIndexedCodebases();
      if (indexes.length === 0) {
        throw new Error('No indexed codebases found');
      }
      const codebasePath = indexes[indexes.length - 1];

      const initialResults = await service.searchCode(codebasePath, userQuery, 25, 0.2);

      // Format initial results for comprehensive strategy generation
      let initialResultsContext = '';

      if (initialResults.length > 0) {
        initialResultsContext = `\nInitial search found ${initialResults.length} results:\n`;

        // Pass ALL results to LLM for comprehensive strategy generation
        initialResults.forEach((result, i) => {
          initialResultsContext += `\nResult ${i + 1}: ${result.path} (lines ${result.startLine}-${result.endLine}, score: ${result.score.toFixed(3)})\n`;
          initialResultsContext += '```\n' + result.content + '\n```\n';
        });
      } else {
        initialResultsContext =
          '\nInitial search found no direct matches. Need comprehensive exploration with alternative search strategies.\n';
      }

      // Generate comprehensive search strategy using LLM with XML format
      const strategyPrompt = `# Task: Plan a comprehensive code search strategy

User Query: ${userQuery}
${knowledgeContext ? `\nKnowledge Context:\n${knowledgeContext}` : ''}
${codeContext ? `\nCodebase Structure:\n${codeContext}` : ''}
${initialResultsContext}

Based on the initial search results above, generate a comprehensive search plan to find ALL relevant code.

Consider:
- If initial results are found, identify gaps and search for:
  - Related implementations and usage patterns
  - Test files and examples
  - Configuration and initialization code
  - Dependencies and imports
  - Error handling and edge cases
- If no initial results, try completely different approaches:
  - Alternative naming conventions
  - Related concepts and synonyms
  - Common patterns for this type of functionality

Generate:
1. 5-10 specific search terms covering different aspects
2. Key file patterns to look for (e.g., *Controller.ts, *Service.js, *.test.ts)
3. Architectural components to investigate

Do NOT include any thinking, reasoning, or explanation.
Respond using XML format with comma-separated values like this:
<strategy>
    <searchTerms>searchTerm1,searchTerm2,searchTerm3,searchTerm4,searchTerm5</searchTerms>
    <filePatterns>*Controller.ts,*Service.js,*Model.ts</filePatterns>
    <components>authentication,database,api</components>
</strategy>

IMPORTANT: 
- Your response must ONLY contain the <strategy></strategy> XML block above
- Put all values in single tags, separated by commas
- Do NOT use nested tags
- Start immediately with <strategy> and end with </strategy>`;

      const strategyResponse = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt: strategyPrompt,
      });

      // Parse XML strategy response
      const strategyXml = parseKeyValueXml(strategyResponse);

      let searchTerms: string[] = [];
      let filePatterns: string[] = [];
      let components: string[] = [];

      if (strategyXml?.searchTerms) {
        // Parse comma-separated terms
        if (typeof strategyXml.searchTerms === 'string') {
          searchTerms = strategyXml.searchTerms
            .split(',')
            .map((term: string) => term.trim())
            .filter((term: string) => term.length > 0);
        } else if (Array.isArray(strategyXml.searchTerms)) {
          searchTerms = strategyXml.searchTerms;
        }
      }

      if (strategyXml?.filePatterns) {
        // Parse comma-separated patterns
        if (typeof strategyXml.filePatterns === 'string') {
          filePatterns = strategyXml.filePatterns
            .split(',')
            .map((pattern: string) => pattern.trim())
            .filter((pattern: string) => pattern.length > 0);
        } else if (Array.isArray(strategyXml.filePatterns)) {
          filePatterns = strategyXml.filePatterns;
        }
      }

      if (strategyXml?.components) {
        // Parse comma-separated components
        if (typeof strategyXml.components === 'string') {
          components = strategyXml.components
            .split(',')
            .map((comp: string) => comp.trim())
            .filter((comp: string) => comp.length > 0);
        } else if (Array.isArray(strategyXml.components)) {
          components = strategyXml.components;
        }
      }

      if (searchTerms.length === 0) {
        throw new Error('Could not generate search strategy');
      }

      // Phase 1: Broad search (include initial results)
      const allResults = [...initialResults];
      for (const term of searchTerms) {
        const results = await service.searchCode(codebasePath, term, 20, 0.2);
        allResults.push(...results);
      }

      // Phase 2: Pattern-based search
      for (const pattern of filePatterns) {
        const results = await service.searchCode(codebasePath, pattern, 10, 0.2);
        allResults.push(...results);
      }

      // Phase 3: Component search
      for (const component of components) {
        const results = await service.searchCode(codebasePath, component, 10, 0.2);
        allResults.push(...results);
      }

      // Deduplicate and sort by score
      const uniqueResults = Array.from(new Map(allResults.map((r) => [r.path, r])).values())
        .sort((a, b) => b.score - a.score)
        .slice(0, 25);

      if (uniqueResults.length === 0) {
        return {
          success: true,
          text: `No results found for the comprehensive search`,
          data: {
            searchTerms,
            filePatterns,
            components,
            results: [],
            searchType: 'advanced',
            codebasePath,
          },
        };
      }

      // Read and analyze files
      const fileContents = new Map<
        string,
        {
          fullContent: string;
          analysis: any;
          highlightedSection?: string;
        }
      >();
      const fileAnalysis = new Map<string, any>();
      const importGraph = new Map<string, Set<string>>();

      for (const result of uniqueResults) {
        try {
          // Use the service.readFile method for consistency
          const fileData = await service.readFile(result.path, codebasePath, {
            start: result.startLine,
            end: result.endLine,
          });

          console.log('######### fileData', fileData);

          // Extract imports/requires
          const imports = new Set<string>();
          const importMatches = fileData.content.matchAll(
            /(?:import|require)\s*(?:\{[^}]*\}|\*\s*as\s*\w+|\w+)?\s*(?:from)?\s*['"]([^'"]+)['"]/g
          );
          for (const match of importMatches) {
            imports.add(match[1]);
          }
          importGraph.set(result.path, imports);

          // Use the patterns already extracted by readFile and add more advanced analysis
          const analysis = {
            ...(fileData.patterns || {}),
            dependencies: Array.from(imports),
            totalLines: fileData.totalLines,
            highlightedSection: fileData.highlightedContent,
          };
          fileAnalysis.set(result.path, analysis);

          fileContents.set(result.path, {
            fullContent: fileData.content,
            analysis,
            highlightedSection: fileData.highlightedContent,
          });
        } catch (error) {
          console.error(`Failed to read file ${result.path}:`, error);
          // Skip files that can't be read
          continue;
        }
      }

      // Build relationships
      const relationships = [];
      for (const [file, imports] of importGraph.entries()) {
        for (const imp of imports) {
          const relatedFile = uniqueResults.find((r) => r.path.includes(imp));
          if (relatedFile) {
            relationships.push({
              from: file,
              to: relatedFile.path,
              type: 'imports',
            });
          }
        }
      }

      // Deep analysis with LLM - Extract comprehensive relevant sections
      const comprehensiveExtractionPrompt = `# Task: Extract comprehensive code sections for architectural analysis

Query: "${userQuery}"

Initial Search Insights:
${
  initialResults.length > 0
    ? `Found ${initialResults.length} initial matches. Top matches include:
${initialResults
  .slice(0, 3)
  .map((r) => `- ${r.path}: ${r.content.slice(0, 100)}...`)
  .join('\n')}`
    : 'No direct matches found initially, exploring alternative approaches.'
}

You have access to ${fileContents.size} complete files after comprehensive searching. Extract ALL relevant code sections that help understand:
1. The complete flow/architecture related to the query
2. All interconnected components
3. Configuration and initialization
4. Error handling and edge cases
5. Tests and examples if available

Files with full content:
${Array.from(fileContents.entries())
  .slice(0, 15)
  .map(([path, data]) => {
    const classes = data.analysis?.classes || [];
    const functions = data.analysis?.functions || [];
    const interfaces = data.analysis?.interfaces || [];
    const imports = data.analysis?.imports || [];

    // Check if this file was in initial results
    const wasInitialResult = initialResults.some((r) => r.path === path);
    const initialNote = wasInitialResult ? ' (found in initial search)' : '';

    return `
File: ${path}${initialNote}
Components: ${classes.length} classes, ${functions.length} functions, ${interfaces.length} interfaces
Imports: ${imports.slice(0, 5).join(', ')}${imports.length > 5 ? '...' : ''}

Full content:
\`\`\`
${data.fullContent}
\`\`\`
`;
  })
  .join('\n---\n')}

Extract multiple relevant sections from each file as needed. Group related code together.

Do NOT include any thinking, reasoning, or explanation.
Respond using XML format like this:
<extraction>
    <section title="Main Implementation" files="file1.ts,file2.ts">
        <code file="file1.ts" startLine="10" endLine="50">
Code content here
        </code>
        <code file="file2.ts" startLine="25" endLine="75">
Related code here
        </code>
    </section>
    <section title="Configuration and Setup" files="config.ts">
        <code file="config.ts" startLine="1" endLine="30">
Config code here
        </code>
    </section>
</extraction>

IMPORTANT: Your response must ONLY contain the <extraction></extraction> XML block above. Start immediately with <extraction> and end with </extraction>.`;

      const extractionResponse = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt: comprehensiveExtractionPrompt,
      });

      // Parse extracted sections
      const extractionXml = parseKeyValueXml(extractionResponse);
      const codeSections: Array<{
        title: string;
        files: string[];
        codes: Array<{
          file: string;
          startLine: number;
          endLine: number;
          content: string;
        }>;
      }> = [];

      if (extractionXml?.extraction?.section) {
        const sections = Array.isArray(extractionXml.extraction.section)
          ? extractionXml.extraction.section
          : [extractionXml.extraction.section];

        sections.forEach((section: any, sectionIdx: number) => {
          const sectionData: {
            title: string;
            files: string[];
            codes: Array<{
              file: string;
              startLine: number;
              endLine: number;
              content: string;
            }>;
          } = {
            title: section.title || `Section ${sectionIdx + 1}`,
            files: [],
            codes: [],
          };

          // Extract code blocks from the section
          if (section.code) {
            const codes = Array.isArray(section.code) ? section.code : [section.code];
            codes.forEach((code: any, codeIdx: number) => {
              // parseKeyValueXml doesn't handle attributes well, extract content directly
              const content = typeof code === 'object' ? code.content || code : code;

              // Try to find which file this code belongs to based on content
              let matchedFile = null;
              for (const [path, data] of fileContents.entries()) {
                if (data.fullContent && data.fullContent.includes(String(content).trim())) {
                  matchedFile = path;
                  break;
                }
              }

              sectionData.codes.push({
                file: matchedFile || `unknown-${codeIdx}`,
                startLine: 1,
                endLine: String(content).split('\n').length,
                content: String(content),
              });

              if (matchedFile && !sectionData.files.includes(matchedFile)) {
                sectionData.files.push(matchedFile);
              }
            });
          }

          if (sectionData.codes.length > 0) {
            codeSections.push(sectionData);
          }
        });
      }

      // Now perform deep architectural analysis based on extracted sections
      const deepAnalysisPrompt = `# Task: Perform deep architectural analysis

Query: "${userQuery}"
Files Analyzed: ${uniqueResults.length}

Key Components Found:
${Array.from(fileAnalysis.entries())
  .slice(0, 10)
  .map(
    ([path, analysis]) => `
${path}:
  - Classes: ${analysis.classes.join(', ') || 'none'}
  - Interfaces: ${analysis.interfaces.join(', ') || 'none'}
  - Key Functions: ${analysis.functions.slice(0, 5).join(', ') || 'none'}
`
  )
  .join('\n')}

Relationships:
${relationships
  .slice(0, 15)
  .map((r) => `${r.from} imports from ${r.to}`)
  .join('\n')}

Extracted Code Sections:
${codeSections
  .map(
    (section) => `
## ${section.title}
Files involved: ${section.files.join(', ')}
${section.codes
  .map(
    (code) => `
From ${code.file}:
\`\`\`
${code.content}
\`\`\`
`
  )
  .join('\n')}
`
  )
  .join('\n')}

Based on the extracted code sections and relationships, provide a comprehensive architectural analysis.

Do NOT include any thinking, reasoning, or explanation.
Respond using XML format like this:
<deepAnalysis>
    <architecture>Overall architecture and design patterns observed</architecture>
    <dataFlow>Data flow and control flow patterns</dataFlow>
    <interactions>Key components and their interactions</interactions>
    <security>Security considerations and potential vulnerabilities</security>
    <performance>Performance implications and optimization opportunities</performance>
    <recommendations>Specific recommendations for the user's query</recommendations>
</deepAnalysis>

IMPORTANT: Your response must ONLY contain the <deepAnalysis></deepAnalysis> XML block above. Start immediately with <deepAnalysis> and end with </deepAnalysis>.`;

      const deepAnalysisResponse = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt: deepAnalysisPrompt,
      });

      // Parse XML response
      const deepAnalysisXml = parseKeyValueXml(deepAnalysisResponse);
      const deepAnalysis = deepAnalysisXml
        ? `## Architecture\n${deepAnalysisXml.architecture || 'No architecture analysis'}\n\n## Data Flow\n${deepAnalysisXml.dataFlow || 'No data flow analysis'}\n\n## Component Interactions\n${deepAnalysisXml.interactions || 'No interaction analysis'}\n\n## Security Considerations\n${deepAnalysisXml.security || 'No security analysis'}\n\n## Performance Implications\n${deepAnalysisXml.performance || 'No performance analysis'}\n\n## Recommendations\n${deepAnalysisXml.recommendations || 'No recommendations'}`
        : 'Deep analysis could not be generated';

      // Generate comprehensive response
      let response = `# Advanced Code Analysis Report\n\n`;
      response += `## Query Analysis\n`;
      response += `**User Query:** ${userQuery}\n`;
      response += `**Search Strategy:**\n`;
      response += `- Search Terms: ${searchTerms.length} terms\n`;
      response += `- File Patterns: ${filePatterns.length} patterns\n`;
      response += `- Components: ${components.length} components\n`;
      response += `- Files Analyzed: ${fileContents.size}\n`;
      response += `- Relationships Found: ${relationships.length}\n\n`;

      response += `## Architectural Analysis\n${deepAnalysis}\n\n`;

      response += `## File Structure Overview\n\n`;

      // Group files by directory
      const filesByDir = new Map<string, any[]>();
      uniqueResults.forEach((result) => {
        const dir = path.dirname(result.path);
        if (!filesByDir.has(dir)) {
          filesByDir.set(dir, []);
        }
        filesByDir.get(dir)?.push(result);
      });

      for (const [dir, files] of filesByDir.entries()) {
        response += `### ${dir}/\n`;
        files.slice(0, 3).forEach((file) => {
          const analysis = fileAnalysis.get(file.path);
          response += `- **${path.basename(file.path)}**`;
          if (analysis) {
            if (analysis.classes.length > 0) {
              response += ` - Classes: ${analysis.classes.slice(0, 3).join(', ')}`;
            }
            if (analysis.functions.length > 0) {
              response += ` - Functions: ${analysis.functions.slice(0, 3).join(', ')}`;
            }
          }
          response += '\n';
        });
        if (files.length > 3) {
          response += `- *... and ${files.length - 3} more files*\n`;
        }
        response += '\n';
      }

      response += `## Extracted Code Sections\n\n`;

      if (codeSections.length > 0) {
        codeSections.forEach((section, index) => {
          response += `### ${section.title}\n`;
          response += `Files: ${section.files.join(', ')}\n\n`;

          section.codes.forEach((code) => {
            response += `**${code.file}** (lines ${code.startLine}-${code.endLine}):\n`;
            response += '```\n' + code.content + '\n```\n\n';
          });
        });
      } else {
        // Fallback to showing top results if extraction failed
        response += `### Top Search Results\n\n`;
        uniqueResults.slice(0, 3).forEach((result, index) => {
          const content = fileContents.get(result.path);
          if (content) {
            response += `#### ${index + 1}. ${result.path}\n`;
            response += `Match score: ${result.score.toFixed(3)}\n`;
            response += `Key components: ${content.analysis?.classes?.length || 0} classes, ${content.analysis?.functions?.length || 0} functions\n`;
            response += '```\n' + (content.highlightedSection || result.content) + '\n```\n\n';
          }
        });
      }

      // Return structured data without sending full response to chat
      // The formatted response is stored in data for REPLY action to use via ACTION_STATE
      return {
        success: true,
        text: `Advanced analysis complete: analyzed ${fileContents.size} files, found ${relationships.length} relationships`,
        values: {
          filesAnalyzed: fileContents.size,
          relationshipsFound: relationships.length,
          searchTerms: searchTerms.length,
          filePatterns: filePatterns.length,
          components: components.length,
          searchType: 'advanced',
          summary: `Advanced analysis of ${fileContents.size} files with ${relationships.length} relationships found`,
          architecture: deepAnalysisXml?.architecture || '',
          dataFlow: deepAnalysisXml?.dataFlow || '',
          interactions: deepAnalysisXml?.interactions || '',
          security: deepAnalysisXml?.security || '',
          performance: deepAnalysisXml?.performance || '',
          recommendations: deepAnalysisXml?.recommendations || '',
          codeSections: codeSections.length,
          topResults: uniqueResults.slice(0, 3).map((r) => ({
            file: r.path,
            score: r.score,
            snippet: r.content.slice(0, 200) + '...',
          })),
        },
        data: {
          actionName: 'SEARCH_CODE_ADVANCED',
          searchTerms,
          filePatterns,
          components,
          results: uniqueResults,
          codebasePath,
          searchType: 'advanced',
          analysis: deepAnalysisXml,
          // Store the full formatted search results for REPLY action to use
          codeSearchResults: {
            type: 'advanced',
            query: userQuery,
            formattedResults: response,
            summary: `Advanced analysis of ${fileContents.size} files with ${relationships.length} relationships found`,
            architecture: deepAnalysisXml?.architecture || '',
            dataFlow: deepAnalysisXml?.dataFlow || '',
            interactions: deepAnalysisXml?.interactions || '',
            security: deepAnalysisXml?.security || '',
            performance: deepAnalysisXml?.performance || '',
            recommendations: deepAnalysisXml?.recommendations || '',
            codeSections: codeSections.length,
            topResults: uniqueResults.slice(0, 3).map((r) => ({
              file: r.path,
              score: r.score,
              snippet: r.content.slice(0, 200) + '...',
            })),
          },
          fileAnalysis: Array.from(fileAnalysis.entries()),
          relationships,
          filesRead: fileContents.size,
          codeSections,
        },
      };
    } catch (error: any) {
      const errorMessage = `Advanced code search failed: ${error.message}`;
      await callback?.({
        text: errorMessage,
        error: true,
      });

      return {
        success: false,
        error: errorMessage,
      };
    }
  },
};
