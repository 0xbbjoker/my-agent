import fs from 'node:fs';
import {
  type Action,
  type ActionExample,
  type ActionResult,
  ChannelType,
  type Content,
  ContentType,
  type HandlerCallback,
  type IAgentRuntime,
  type Memory,
  type Media,
  ModelType,
  type State,
  composePromptFromState,
  parseJSONObjectFromText,
  parseKeyValueXml,
  trimTokens,
  getLocalServerUrl,
  logger,
} from '@elizaos/core';

export const summarizationTemplate = `# Summarized so far (we are adding to this)
{{currentSummary}}

# Current attachments we are summarizing
{{attachmentsWithText}}

Summarization objective: {{objective}}

# Instructions: Summarize the attachments with a focus on technical content. 

For technical attachments (code, logs, errors):
- Extract and highlight any code snippets, preserving key parts
- Identify error messages, exceptions, or debug information
- Note configuration settings or environment details
- Summarize the technical issue or implementation shown

For other attachments:
- Provide a clear summary based on the objective

Return the summary directly without any acknowledgment. Capture all important technical details. Only respond with the new summary text.`;

/**
 * Template for generating a summary of specific attachments based on recent messages.
 * This template includes placeholders for recentMessages, senderName, objective, and attachmentIds.
 * To generate a response, the user's objective and a list of attachment IDs must be determined.
 *
 * @type {string}
 */
export const attachmentIdsTemplate = `# Messages we are summarizing
{{recentMessages}}

# Instructions: {{senderName}} is requesting a summary of specific attachments. Your goal is to determine their objective, along with the list of attachment IDs to summarize.
The "objective" is a detailed description of what the user wants to summarize based on the conversation.
The "attachmentIds" is an array of attachment IDs that the user wants to summarize. If not specified, default to including all attachments from the conversation.

Your response must be formatted as a JSON block with this structure:
\`\`\`json
{
  "objective": "<What the user wants to summarize>",
  "attachmentIds": ["<Attachment ID 1>", "<Attachment ID 2>", ...]
}
\`\`\`
`;

/**
 * Template for extracting technical content from images, specifically code and debug logs
 */
export const technicalImageDescriptionTemplate = `# Technical Image Analysis

Analyze this image and extract any technical content, focusing on:
1. Code snippets (any programming language)
2. Debug logs, error messages, or stack traces
3. Terminal/console output
4. Configuration files or settings
5. Technical diagrams or architecture

Provide a comprehensive extraction of all text and technical content visible in the image.

For code, preserve exact formatting and indentation.
For logs, maintain timestamps and log levels if present.
For errors, capture the full error message and stack trace.

Respond using XML format:
<response>
    <title>Brief title describing the image content</title>
    <description>Overall description of what the image shows</description>
    <text>Complete extraction of all readable text, code, logs, or technical content from the image</text>
</response>

IMPORTANT: 
- In the <text> section, preserve ALL visible text exactly as shown
- Use appropriate formatting (newlines, spacing) to maintain readability
- If code is present, maintain proper indentation
- If multiple sections exist, separate them clearly`;

/**
 * Processes attachments to extract technical content from images
 * @param {Media[]} attachments - Array of attachments to process
 * @param {IAgentRuntime} runtime - The agent runtime for accessing AI models
 * @returns {Promise<Media[]>} - Returns processed attachments with extracted technical content
 */
async function processTechnicalAttachments(
  attachments: Media[],
  runtime: IAgentRuntime
): Promise<Media[]> {
  if (!attachments || attachments.length === 0) {
    return [];
  }

  logger.debug(`[CHAT_WITH_ATTACHMENTS] Processing ${attachments.length} attachment(s)`);

  const processedAttachments: Media[] = [];

  for (const attachment of attachments) {
    try {
      // Start with the original attachment
      const processedAttachment: Media = { ...attachment };

      // Only process images that don't already have descriptions
      if (attachment.contentType === ContentType.IMAGE && !attachment.description) {
        logger.debug(
          `[CHAT_WITH_ATTACHMENTS] Generating technical description for image: ${attachment.url}`
        );

        const isRemote = /^(http|https):\/\//.test(attachment.url);
        let imageUrl = isRemote ? attachment.url : getLocalServerUrl(attachment.url);

        if (!isRemote) {
          // Convert local images to base64 for model processing
          const res = await fetch(imageUrl);
          if (!res.ok) throw new Error(`Failed to fetch image: ${res.statusText}`);

          const arrayBuffer = await res.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);
          const contentType = res.headers.get('content-type') || 'application/octet-stream';
          imageUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
        }

        try {
          const response = await runtime.useModel(ModelType.IMAGE_DESCRIPTION, {
            prompt: technicalImageDescriptionTemplate,
            imageUrl,
          });

          if (typeof response === 'string') {
            // Parse XML response
            const parsedXml = parseKeyValueXml(response);

            if (parsedXml?.description && parsedXml?.text) {
              processedAttachment.description = parsedXml.description;
              processedAttachment.title = parsedXml.title || 'Technical Image';
              processedAttachment.text = parsedXml.text;

              logger.debug(
                `[CHAT_WITH_ATTACHMENTS] Extracted technical content: ${processedAttachment.text?.substring(0, 200)}...`
              );
            } else {
              logger.warn(
                `[CHAT_WITH_ATTACHMENTS] Failed to parse XML response for image description`
              );
            }
          } else {
            logger.warn(`[CHAT_WITH_ATTACHMENTS] Unexpected response format for image description`);
          }
        } catch (error) {
          logger.error(`[CHAT_WITH_ATTACHMENTS] Error generating image description:`, error);
          // Continue processing without description
        }
      }

      processedAttachments.push(processedAttachment);
    } catch (error) {
      logger.error(
        `[CHAT_WITH_ATTACHMENTS] Failed to process attachment ${attachment.url}:`,
        error
      );
      // Add the original attachment if processing fails
      processedAttachments.push(attachment);
    }
  }

  return processedAttachments;
}

/**
 * Retrieves attachment IDs from a model using a prompt generated from the current state and a template.
 * @param {IAgentRuntime} runtime - The agent runtime to use for interaction with models
 * @param {Memory} _message - The memory object
 * @param {State} state - The current state of the conversation
 * @returns {Promise<{ objective: string; attachmentIds: string[] } | null>} An object containing the objective and attachment IDs, or null if the data could not be retrieved after multiple attempts
 */
const getAttachmentIds = async (
  runtime: IAgentRuntime,
  _message: Memory,
  state: State
): Promise<{ objective: string; attachmentIds: string[] } | null> => {
  const prompt = composePromptFromState({
    state,
    template: attachmentIdsTemplate,
  });

  for (let i = 0; i < 5; i++) {
    const response = await runtime.useModel(ModelType.TEXT_SMALL, {
      prompt,
    });
    // try parsing to a json object
    const parsedResponse = parseJSONObjectFromText(response) as {
      objective: string;
      attachmentIds: string[];
    } | null;
    // see if it contains objective and attachmentIds
    if (parsedResponse?.objective && parsedResponse?.attachmentIds) {
      return parsedResponse;
    }
  }
  return null;
};

/**
 * Represents an action to summarize user request informed by specific attachments based on their IDs.
 * If a user asks to chat with a PDF, or wants more specific information about a link or video or anything else they've attached, this is the action to use.
 * @typedef {Object} summarizeAction
 * @property {string} name - The name of the action
 * @property {string[]} similes - Similar actions related to summarization with attachments
 * @property {string} description - Description of the action
 * @property {Function} validate - Validation function to check if the action should be triggered based on keywords in the message
 * @property {Function} handler - Handler function to process the user request, summarize attachments, and provide a summary
 * @property {Object[]} examples - Examples demonstrating how to use the action with message content and expected responses
 */

export const chatWithAttachments: Action = {
  name: 'CHAT_WITH_ATTACHMENTS',
  similes: [
    'CHAT_WITH_ATTACHMENT',
    'SUMMARIZE_FILES',
    'SUMMARIZE_FILE',
    'SUMMARIZE_ATACHMENT',
    'CHAT_WITH_PDF',
    'ATTACHMENT_SUMMARY',
    'RECAP_ATTACHMENTS',
    'SUMMARIZE_FILE',
    'SUMMARIZE_VIDEO',
    'SUMMARIZE_AUDIO',
    'SUMMARIZE_IMAGE',
    'SUMMARIZE_DOCUMENT',
    'SUMMARIZE_LINK',
    'ATTACHMENT_SUMMARY',
    'FILE_SUMMARY',
  ],
  description:
    "Answer a user request informed by specific attachments based on their IDs. If a user asks to chat with a PDF, or wants more specific information about a link or video or anything else they've attached, this is the action to use.",
  validate: async (_runtime: IAgentRuntime, message: Memory, _state: State) => {
    const room = await _runtime.getRoom(message.roomId);

    // Only validate for Discord GROUP channels - this action is Discord-specific
    if (room?.type !== ChannelType.GROUP || room?.source !== 'discord') {
      return false;
    }

    // only show if one of the keywords are in the message
    const keywords: string[] = [
      'attachment',
      'summary',
      'summarize',
      'research',
      'pdf',
      'video',
      'audio',
      'image',
      'document',
      'link',
      'file',
      'attachment',
      'summarize',
      'code',
      'report',
      'write',
      'details',
      'information',
      'talk',
      'chat',
      'read',
      'listen',
      'watch',
    ];
    return keywords.some((keyword) =>
      message.content.text?.toLowerCase().includes(keyword.toLowerCase())
    );
  },
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback
  ): Promise<ActionResult> => {
    const callbackData: Content = {
      text: '', // fill in later
      actions: ['CHAT_WITH_ATTACHMENTS_RESPONSE'],
      source: message.content.source,
      attachments: [],
    };

    // 1. extract attachment IDs from the message
    const attachmentData = await getAttachmentIds(runtime, message, state);
    if (!attachmentData) {
      console.error("Couldn't get attachment IDs from message");
      await runtime.createMemory(
        {
          entityId: message.entityId,
          agentId: message.agentId,
          roomId: message.roomId,
          content: {
            source: message.content.source,
            thought: "I tried to chat with attachments but I couldn't get attachment IDs",
            actions: ['CHAT_WITH_ATTACHMENTS_FAILED'],
          },
          metadata: {
            type: 'CHAT_WITH_ATTACHMENTS',
          },
        },
        'messages'
      );
      return {
        success: false,
        text: 'Failed to extract attachment IDs from message',
        values: {
          error: 'Could not determine which attachments to summarize',
          actionName: 'CHAT_WITH_ATTACHMENTS',
        },
        data: {
          actionName: 'CHAT_WITH_ATTACHMENTS',
          error: 'Failed to get attachment IDs',
        },
      };
    }

    const { objective, attachmentIds } = attachmentData;

    const conversationLength = runtime.getConversationLength();

    const recentMessages = await runtime.getMemories({
      tableName: 'messages',
      roomId: message.roomId,
      count: conversationLength,
      unique: false,
    });

    // This is pretty gross but it can catch cases where the returned generated UUID is stupidly wrong for some reason
    const attachments = recentMessages
      .filter((msg) => msg.content.attachments && msg.content.attachments.length > 0)
      .flatMap((msg) => msg.content.attachments)
      // Ensure attachment is not undefined before accessing properties
      .filter(
        (attachment) =>
          attachment &&
          (attachmentIds
            .map((attch) => attch.toLowerCase().slice(0, 5))
            .includes(attachment.id.toLowerCase().slice(0, 5)) ||
            // or check the other way
            attachmentIds.some((id) => {
              const attachmentId = id.toLowerCase().slice(0, 5);
              // Add check here too
              return attachment && attachment.id.toLowerCase().includes(attachmentId);
            }))
      );

    // Process attachments to extract technical content from images
    logger.debug(
      `[CHAT_WITH_ATTACHMENTS] Processing ${attachments.length} attachments for technical content`
    );
    const processedAttachments = await processTechnicalAttachments(attachments as Media[], runtime);

    const attachmentsWithText = processedAttachments
      // Ensure attachment is not undefined before accessing properties
      .filter((attachment): attachment is NonNullable<typeof attachment> => !!attachment)
      .map((attachment) => {
        // Build a comprehensive text representation of each attachment
        let text = `# ${attachment.title || 'Attachment'}\n`;

        if (attachment.description) {
          text += `**Description:** ${attachment.description}\n\n`;
        }

        if (attachment.text) {
          text += `**Content:**\n${attachment.text}\n`;
        } else if (!attachment.description) {
          // If no text or description, indicate the attachment type
          text += `*[${attachment.contentType || 'Unknown'} attachment - no text content extracted]*\n`;
        }

        return text;
      })
      .join('\n\n');

    let currentSummary = '';

    const chunkSize = 8192;

    state.values.attachmentsWithText = attachmentsWithText;
    state.values.objective = objective;
    const template = await trimTokens(summarizationTemplate, chunkSize, runtime);
    const prompt = composePromptFromState({
      state,
      // make sure it fits, we can pad the tokens a bit
      // Get the model's tokenizer based on the current model being used
      template,
    });

    const summary = await runtime.useModel(ModelType.TEXT_SMALL, {
      prompt,
    });

    currentSummary = `${currentSummary}\n${summary}`;

    if (!currentSummary) {
      console.error("No summary found, that's not good!");
      await runtime.createMemory(
        {
          entityId: message.entityId,
          agentId: message.agentId,
          roomId: message.roomId,
          content: {
            source: message.content.source,
            thought: "I tried to chat with attachments but I couldn't get a summary",
            actions: ['CHAT_WITH_ATTACHMENTS_FAILED'],
          },
          metadata: {
            type: 'CHAT_WITH_ATTACHMENTS',
          },
        },
        'messages'
      );
      return {
        success: false,
        text: 'Failed to generate summary',
        values: {
          error: 'Could not generate summary from attachments',
          actionName: 'CHAT_WITH_ATTACHMENTS',
          objective,
          attachmentIds,
        },
        data: {
          actionName: 'CHAT_WITH_ATTACHMENTS',
          error: 'No summary generated',
        },
      };
    }

    const summaryText = currentSummary.trim();
    callbackData.text = summaryText;

    // Check if any technical content was extracted
    const technicalContentFound = processedAttachments.some(
      (att) => att.contentType === ContentType.IMAGE && att.text && att.text.length > 0
    );

    // Extract key technical findings
    const technicalFindings = processedAttachments
      .filter((att) => att.text && att.text.length > 0)
      .map((att) => ({
        title: att.title || 'Untitled',
        type: att.contentType,
        hasCode:
          att.text?.includes('```') ||
          att.text?.includes('function') ||
          att.text?.includes('class'),
        hasErrors:
          att.text?.toLowerCase().includes('error') ||
          att.text?.toLowerCase().includes('exception'),
        contentLength: att.text?.length || 0,
      }));

    // Prepare the values to return for action chaining
    const returnValues = {
      actionName: 'CHAT_WITH_ATTACHMENTS',
      summary: summaryText,
      objective,
      attachmentIds,
      attachmentCount: attachments.length,
      technicalContentFound,
      technicalFindings,
      processedCount: processedAttachments.length,
    };

    if (
      summaryText &&
      (summaryText.split('\n').length < 4 || summaryText.split(' ').length < 100)
    ) {
      // Short summary - send directly
      const formattedSummary = `Here is the summary:
\`\`\`md
${summaryText}
\`\`\`
`;
      callbackData.text = formattedSummary;
      await callback(callbackData);

      return {
        success: true,
        text: 'Generated summary from attachments',
        values: {
          ...returnValues,
          summaryType: 'short',
          formattedSummary,
        },
        data: {
          actionName: 'CHAT_WITH_ATTACHMENTS',
          summaryGenerated: true,
          summaryLength: summaryText.length,
        },
      };
    } else if (summaryText) {
      // Long summary - save to file
      const summaryDir = 'cache';
      const summaryFilename = `${summaryDir}/summary_${Date.now()}.md`;
      try {
        await fs.promises.mkdir(summaryDir, { recursive: true });

        // Write file directly first
        await fs.promises.writeFile(summaryFilename, summaryText, 'utf8');

        // Then cache it
        await runtime.setCache<string>(summaryFilename, summaryText);

        await callback(
          {
            ...callbackData,
            text: `I've attached the summary of the requested attachments as a text file.`,
          },
          [summaryFilename]
        );

        return {
          success: true,
          text: 'Generated summary from attachments (saved to file)',
          values: {
            ...returnValues,
            summaryType: 'file',
            summaryFilename,
            formattedSummary: summaryText,
          },
          data: {
            actionName: 'CHAT_WITH_ATTACHMENTS',
            summaryGenerated: true,
            summaryLength: summaryText.length,
            savedToFile: true,
            filename: summaryFilename,
          },
        };
      } catch (error) {
        console.error('Error in file/cache process:', error);
        return {
          success: false,
          text: 'Failed to save summary to file',
          values: {
            ...returnValues,
            error: 'Failed to save summary file',
          },
          data: {
            actionName: 'CHAT_WITH_ATTACHMENTS',
            error: error instanceof Error ? error.message : String(error),
          },
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    } else {
      console.warn('Empty response from chat with attachments action, skipping');
      return {
        success: false,
        text: 'No summary generated - response was empty',
        values: {
          ...returnValues,
          error: 'Empty summary response',
        },
        data: {
          actionName: 'CHAT_WITH_ATTACHMENTS',
          error: 'Empty summary',
        },
      };
    }
  },
  examples: [
    [
      {
        name: '{{name1}}',
        content: {
          text: 'Can you summarize the attachments b3e23, c4f67, and d5a89?',
        },
      },
      {
        name: '{{name2}}',
        content: {
          text: "Sure thing! I'll pull up those specific attachments and provide a summary of their content.",
          actions: ['CHAT_WITH_ATTACHMENTS'],
        },
      },
    ],
    [
      {
        name: '{{name1}}',
        content: {
          text: 'I need a technical summary of the PDFs I sent earlier - a1b2c3.pdf, d4e5f6.pdf, and g7h8i9.pdf',
        },
      },
      {
        name: '{{name2}}',
        content: {
          text: "I'll take a look at those specific PDF attachments and put together a technical summary for you. Give me a few minutes to review them.",
          actions: ['CHAT_WITH_ATTACHMENTS'],
        },
      },
    ],
    [
      {
        name: '{{name1}}',
        content: {
          text: "Can you watch this video for me and tell me which parts you think are most relevant to the report I'm writing? (the one I attached in my last message)",
        },
      },
      {
        name: '{{name2}}',
        content: {
          text: 'sure, no problem.',
          actions: ['CHAT_WITH_ATTACHMENTS'],
        },
      },
    ],
    [
      {
        name: '{{name1}}',
        content: {
          text: 'can you read my blog post and give me a detailed breakdown of the key points I made, and then suggest a handful of tweets to promote it?',
        },
      },
      {
        name: '{{name2}}',
        content: {
          text: 'great idea, give me a minute',
          actions: ['CHAT_WITH_ATTACHMENTS'],
        },
      },
    ],
  ] as ActionExample[][],
} as Action;

export default chatWithAttachments;
