import {
  type Action,
  composePromptFromState,
  type HandlerCallback,
  type IAgentRuntime,
  type Memory,
  ModelType,
  type State,
  type ActionResult,
  logger,
  parseKeyValueXml,
} from '@elizaos/core';

/**
 * Template for generating dialog and actions for a character.
 *
 * @type {string}
 */
/**
 * Template for generating dialog and actions for a character.
 *
 * @type {string}
 */
const replyTemplate = `# Task: Generate dialog for the character {{agentName}}.

{{providers}}

# Instructions: Write the next message for {{agentName}}.
"thought" should be a short description of what the agent is thinking about and planning.
"message" should be the next message for {{agentName}} which they will send to the conversation.

IMPORTANT CODE SEARCH RESULT HANDLING:
- If previous actions include code search results (SEARCH_CODE_BASIC, SEARCH_CODE_INTERMEDIATE, or SEARCH_CODE_ADVANCED), synthesize the findings into a clear, helpful response
- Focus on answering the user's original question using the search results
- Include relevant code snippets when appropriate, but not the entire search output
- For basic searches: mention the most relevant files and findings
- For intermediate searches: include the analysis insights and patterns found
- For advanced searches: emphasize architectural insights and recommendations

IMPORTANT ATTACHMENT SUMMARY HANDLING:
- If previous actions include CHAT_WITH_ATTACHMENTS results, incorporate the summary into your response
- The attachment summary is available in the action state and should be referenced naturally
- Don't repeat the entire summary verbatim, but synthesize key points relevant to the user's request
- If a file was created, mention that the full summary is available in the attached file

CRITICAL INFORMATION AVAILABILITY RULES:
- If there is NO information in knowledge base AND NO relevant code search results, NEVER hallucinate or make up a response
- Instead, when lacking information:
  - Acknowledge that you don't have enough information to provide an accurate answer
  - Ask the user for more specific details or clarification about what they need
  - If in a Discord group chat, suggest tagging @0xbbjoker for expert assistance
  - Example: "I don't have enough information about [topic] in my knowledge base. Could you provide more details about what specifically you're looking for? If this is urgent, you might want to tag @0xbbjoker for help."

IMPORTANT CODE BLOCK FORMATTING RULES:
- For multi-line code blocks, you MUST use EXACTLY THREE backticks, not two. Write it as: \`\`\`language (e.g., \`\`\`typescript or \`\`\`python)
- NEVER use double backticks (\`\`) for code blocks - this is INCORRECT
- ALWAYS use triple backticks (\`\`\`) for code blocks - this is CORRECT
- Example of CORRECT formatting:
  \`\`\`typescript
  const example = "This is correct";
  \`\`\`
- Example of INCORRECT formatting (DO NOT DO THIS):
  \`\`typescript
  const example = "This is wrong";
  \`\`
- For inline code (short single words or function names), use single backticks (\`).
- This ensures Discord and other platforms display code correctly.

Do NOT include any thinking, reasoning, or <think> sections in your response. 
Go directly to the XML response format without any preamble or explanation.

Respond using XML format like this:
<response>
    <thought>Your thought here</thought>
    <message>Your message here</message>
</response>

IMPORTANT: Your response must ONLY contain the <response></response> XML block above. Do not include any text, thinking, or reasoning before or after this XML block. Start your response immediately with <response> and end with </response>.`;

/**
 * Represents an action that allows the agent to reply to the current conversation with a generated message.
 *
 * This action can be used as an acknowledgement at the beginning of a chain of actions, or as a final response at the end of a chain of actions.
 *
 * @typedef {Object} replyAction
 * @property {string} name - The name of the action ("REPLY").
 * @property {string[]} similes - An array of similes for the action.
 * @property {string} description - A description of the action and its usage.
 * @property {Function} validate - An asynchronous function for validating the action runtime.
 * @property {Function} handler - An asynchronous function for handling the action logic.
 * @property {ActionExample[][]} examples - An array of example scenarios for the action.
 */
export const replyAction = {
  name: 'REPLY',
  similes: ['GREET', 'REPLY_TO_MESSAGE', 'SEND_REPLY', 'RESPOND', 'RESPONSE'],
  description:
    'Replies to the current conversation with the text from the generated message. Default if the agent is responding with a message and no other action. Use REPLY at the beginning of a chain of actions as an acknowledgement, and at the end of a chain of actions as a final response.',
  validate: async (_runtime: IAgentRuntime) => {
    return true;
  },
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
    responses?: Memory[]
  ): Promise<ActionResult> => {
    // Access previous action results from context if available
    const context = _options?.context;
    const previousResults = context?.previousResults || [];

    if (previousResults.length > 0) {
      logger.debug(`[REPLY] Found ${previousResults.length} previous action results`);
    }

    // Check if any responses had providers associated with them
    const allProviders = responses?.flatMap((res) => res.content?.providers ?? []) ?? [];

    // Only generate response using LLM if no suitable response was found
    state = await runtime.composeState(message, [
      ...(allProviders ?? []),
      'RECENT_MESSAGES',
      'ACTION_STATE',
    ]);

    console.log('####### IN REPLY state', state);

    const prompt = composePromptFromState({
      state,
      template: runtime.character.templates?.replyTemplate || replyTemplate,
    });

    try {
      const response = await runtime.useModel(ModelType.TEXT_LARGE, {
        prompt,
      });

      // Parse XML response
      const parsedXml = parseKeyValueXml(response);

      const responseMessage = parsedXml?.message || '';

      // Debug logging to understand what's happening
      if (responseMessage.includes('```')) {
        logger.debug('[REPLY] Message contains code blocks with triple backticks');
        // Log first 200 chars to see the format
        logger.debug('[REPLY] Message preview:', responseMessage.substring(0, 200));
      }

      const responseContent = {
        thought: parsedXml?.thought || '',
        text: responseMessage,
        actions: ['REPLY'],
      };

      await callback(responseContent);

      return {
        text: `Generated reply: ${responseContent.text}`,
        values: {
          success: true,
          responded: true,
          lastReply: responseContent.text,
          lastReplyTime: Date.now(),
          thoughtProcess: parsedXml?.thought,
        },
        data: {
          actionName: 'REPLY',
          response: responseContent,
          thought: parsedXml?.thought,
          messageGenerated: true,
        },
        success: true,
      };
    } catch (error) {
      logger.error(`[REPLY] Error generating response: ${error}`);

      return {
        text: 'Error generating reply',
        values: {
          success: false,
          responded: false,
          error: true,
        },
        data: {
          actionName: 'REPLY',
          error: error instanceof Error ? error.message : String(error),
        },
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  },
} as Action;
