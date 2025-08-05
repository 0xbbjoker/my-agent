# Code Context Plugin for ElizaOS

This plugin provides semantic code search capabilities for ElizaOS agents using the @zilliz/code-context-core library.

## Features

- 🔍 Semantic code search across your codebase
- 📖 Automatic code indexing with progress tracking
- 🚀 Lazy loading support for better performance
- 🎯 Three search complexity levels (basic, intermediate, advanced)
- 🧠 AI-powered code understanding using embeddings

## Configuration

Add these settings to your agent's environment or settings:

```env
# Required
OPENAI_API_KEY=your-openai-api-key
CODEBASE_PATH=/path/to/your/codebase

# Optional
MILVUS_ADDRESS=localhost:19530  # Default: localhost:19530
MILVUS_TOKEN=your-milvus-token  # If authentication is enabled
AUTO_INDEX_CODEBASE=true         # Default: true (set to false for manual indexing)
```

## How It Works

### Initialization Flow

1. **Service Start**: When the plugin starts, it checks for the required configuration
2. **Auto-indexing**: If `AUTO_INDEX_CODEBASE` is true (default), the codebase is indexed asynchronously after startup
3. **Lazy Loading**: The service is ready immediately, and indexing happens in the background
4. **Search Readiness**: Search operations will warn if indexing is not complete

### Progress Tracking

The plugin provides detailed progress information during indexing:

```
📖 Starting to index codebase at: /path/to/codebase
🔍 Scanning files and generating embeddings...
📊 Indexing complete in 45.2s
   - Files indexed: 234
   - Code chunks created: 1,456
   - Average chunks per file: 6.2
```

### Search Operations

During search, you'll see:

```
🔎 Searching for: "authentication flow"
⏱️  Search completed in 0.8s
📋 Found 5 relevant results (min score: 0.3)
```

## Usage

The plugin provides three search actions with increasing complexity:

### Basic Search

Simple keyword-based semantic search:

```
"Find code related to user authentication"
```

### Intermediate Search

More detailed search with context:

```
"Show me the database connection logic in the backend services"
```

### Advanced Search

Complex queries with specific requirements:

```
"Find all React components that handle form validation and show their error handling logic"
```

## Manual Control

If you disable auto-indexing, you can manually control the indexing:

```typescript
// In your code
const service = runtime.getService<CodeContextService>('code-context');
await service.indexMainCodebase();
```

## Dependencies

- **Milvus**: Vector database for storing code embeddings
  - Run with Docker: `docker run -p 19530:19530 milvusdb/milvus:latest`
- **OpenAI API**: For generating embeddings (uses text-embedding-3-small model)

## Architecture

The plugin uses:

- AST-based code splitting for better understanding of code structure
- Semantic embeddings for similarity search
- Milvus vector database for efficient similarity matching
- Lazy loading to avoid blocking agent startup

## Troubleshooting

### Codebase not indexed

- Check that `CODEBASE_PATH` is set correctly
- Verify the path exists and contains code files
- Check logs for indexing errors
- The plugin automatically handles .npmignore files with `*` patterns that would exclude source files

### Search returns no results

- Ensure indexing is complete (check logs)
- Try broader search terms
- Verify the codebase contains relevant code

### Milvus connection errors

- Ensure Milvus is running on the configured address
- Check if authentication is needed (set `MILVUS_TOKEN`)
- Verify network connectivity
