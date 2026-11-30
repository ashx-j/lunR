import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { Type } from "typebox";
import type { IntercomClient } from "./broker/client.ts";
import { ensureConnected, resolveSessionTarget } from "./connection.ts";
import { firstTextContent, formatAttachments, getErrorMessage, previewText, toError } from "./format.ts";
import { INTERCOM_SESSION_ID_ENV, type IntercomState, rejectReplyWaiter, syncPresenceIdentity, waitForReply } from "./intercom-state.ts";
import {
  type ContactSupervisorReason,
  formatSupervisorInterviewRequest,
  parseStructuredSupervisorReply,
  validateSupervisorInterviewRequest,
} from "./supervisor-interview.ts";
import type { Message } from "./types.ts";

const SUBAGENT_ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
const SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV = "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID";
const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";

interface ChildOrchestratorMetadata {
  orchestratorTarget: string;
  orchestratorSessionId?: string;
  runId: string;
  agent: string;
  index: string;
  sessionName?: string;
}
export function readChildOrchestratorMetadata(): ChildOrchestratorMetadata | null {
  const orchestratorTarget = process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV]?.trim();
  const orchestratorSessionId = process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV]?.trim()
    || process.env[INTERCOM_SESSION_ID_ENV]?.trim();
  const runId = process.env[SUBAGENT_RUN_ID_ENV]?.trim();
  const agent = process.env[SUBAGENT_CHILD_AGENT_ENV]?.trim();
  const index = process.env[SUBAGENT_CHILD_INDEX_ENV]?.trim();
  if (!orchestratorTarget || !runId || !agent || !index) {
    return null;
  }
  const sessionName = process.env[SUBAGENT_INTERCOM_SESSION_NAME_ENV]?.trim();
  return {
    orchestratorTarget,
    ...(orchestratorSessionId ? { orchestratorSessionId } : {}),
    runId,
    agent,
    index,
    ...(sessionName ? { sessionName } : {}),
  };
}
function formatChildOrchestratorMessage(kind: "ask" | "update" | "interview", metadata: ChildOrchestratorMetadata, message: string): string {
  const heading = kind === "ask"
    ? "Subagent needs a supervisor decision."
    : kind === "interview"
      ? "Subagent requests a structured supervisor interview."
      : "Subagent progress update.";
  return [
    heading,
    `Run: ${metadata.runId}`,
    `Agent: ${metadata.agent}`,
    `Child index: ${metadata.index}`,
    metadata.sessionName ? `Child intercom target: ${metadata.sessionName}` : undefined,
    "",
    message,
  ].filter((line): line is string => line !== undefined).join("\n");
}
async function resolveSupervisorTarget(activeClient: IntercomClient, metadata: ChildOrchestratorMetadata): Promise<string> {
  if (metadata.orchestratorSessionId) {
    const bySessionId = await resolveSessionTarget(activeClient, metadata.orchestratorSessionId);
    if (bySessionId) {
      return bySessionId;
    }
  }
  return await resolveSessionTarget(activeClient, metadata.orchestratorTarget) ?? metadata.orchestratorTarget;
}

/** Registers `contact_supervisor`, the subagent child's tool for asking or updating the session that launched it. */
export function registerContactSupervisorTool(state: IntercomState, childOrchestratorMetadata: ChildOrchestratorMetadata): void {
  const { pi } = state;
  pi.registerTool({
    name: "contact_supervisor",
    label: "Contact Supervisor",
    description: "Subagent-only tool for contacting the supervisor agent that delegated this task. Use need_decision when blocked, uncertain, needing approval, or facing a product/API/scope decision before continuing; this waits for the supervisor's reply. Use interview_request when multiple structured questions need supervisor answers; this also waits for a reply. Use progress_update only for meaningful progress or unexpected discoveries that change the plan; this does not wait for a reply. Do not use for routine completion handoffs.",
    promptSnippet: "Subagent-only: contact the supervisor for decisions, structured interviews, or meaningful plan-changing updates. Do not use for routine completion handoffs.",
    promptGuidelines: [
      "Use contact_supervisor with reason='need_decision' when a subagent is blocked, uncertain, needs approval, or faces a product/API/scope decision before continuing.",
      "Use contact_supervisor with reason='interview_request' when the child needs multiple structured answers from the supervisor in one blocking exchange.",
      "Use contact_supervisor with reason='progress_update' only for meaningful progress or unexpected discoveries that change the plan.",
      "Do not use contact_supervisor for routine completion handoffs; return the final subagent result normally.",
    ],
    parameters: Type.Object({
      reason: StringEnum(["need_decision", "progress_update", "interview_request"] as const, {
        description: "Contact reason: 'need_decision' waits for a reply; 'interview_request' sends structured questions and waits for a reply; 'progress_update' sends a non-blocking update",
      }),
      message: Type.Optional(Type.String({
        description: "Decision request, optional interview note, or meaningful progress update for the supervisor",
      })),
      interview: Type.Optional(Type.Object({
        title: Type.Optional(Type.String()),
        description: Type.Optional(Type.String()),
        questions: Type.Array(Type.Object({
          id: Type.String(),
          type: StringEnum(["single", "multi", "text", "image", "info"] as const, {
            description: "Question type: single, multi, text, image, or info",
          }),
          question: Type.String(),
          options: Type.Optional(Type.Array(Type.Any())),
          context: Type.Optional(Type.String()),
        })),
      }, { description: "Structured interview request for reason='interview_request'" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const reason = params.reason as ContactSupervisorReason;
      if (reason !== "need_decision" && reason !== "progress_update" && reason !== "interview_request") {
        return {
          content: [{ type: "text", text: "Invalid reason. Use 'need_decision', 'interview_request', or 'progress_update'." }],
          details: { error: true },
        };
      }
      if ((reason === "need_decision" || reason === "progress_update") && typeof params.message !== "string") {
        return {
          content: [{ type: "text", text: `Missing 'message' parameter for reason '${reason}'.` }],
          details: { error: true },
        };
      }
      const interviewValidation = reason === "interview_request"
        ? validateSupervisorInterviewRequest(params.interview)
        : undefined;
      if (interviewValidation?.ok === false) {
        return {
          content: [{ type: "text", text: `Invalid interview request: ${interviewValidation.error}` }],
          details: { error: true },
        };
      }
      const supervisorInterview = interviewValidation?.ok === true ? interviewValidation.interview : undefined;

      let connectedClient: IntercomClient;
      try {
        connectedClient = await ensureConnected(state, "tool");
      } catch (error) {
        return {
          content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }

      syncPresenceIdentity(state, ctx.sessionManager.getSessionId());

      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Cancelled" }],
          details: { error: true },
        };
      }

      const metadata = childOrchestratorMetadata;
      let sendTo: string;
      try {
        sendTo = await resolveSupervisorTarget(connectedClient, metadata);
      } catch (error) {
        return {
          content: [{ type: "text", text: `Failed to resolve supervisor target: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Cancelled" }],
          details: { error: true },
        };
      }
      if (sendTo === connectedClient.sessionId) {
        return {
          content: [{ type: "text", text: "Cannot message the current session" }],
          details: { error: true },
        };
      }

      if (reason === "progress_update") {
        const message = params.message as string;
        try {
          const result = await connectedClient.send(sendTo, {
            text: formatChildOrchestratorMessage("update", metadata, message),
          });
          if (!result.delivered) {
            const errorText = result.reason ?? "Session may not exist or has disconnected.";
            return {
              content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
              details: { messageId: result.id, delivered: false, reason: result.reason },
            };
          }
          pi.appendEntry("intercom_sent", {
            to: metadata.orchestratorTarget,
            message: { text: message, reason },
            messageId: result.id,
            timestamp: Date.now(),
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          return {
            content: [{ type: "text", text: `Progress update sent to supervisor ${metadata.orchestratorTarget}` }],
            details: { messageId: result.id, delivered: true },
          };
        } catch (error) {
          return {
            content: [{ type: "text", text: `Failed to send progress update: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }
      }

      if (state.replyWaiter) {
        return {
          content: [{ type: "text", text: "Already waiting for a reply" }],
          details: { error: true },
        };
      }

      let replyPromise: Promise<Message> | null = null;
      try {
        const questionId = randomUUID();
        replyPromise = waitForReply(state, sendTo, questionId, signal, () => connectedClient.cancelAsk(questionId));
        replyPromise.catch(() => undefined);
        if (signal?.aborted) {
          rejectReplyWaiter(state, new Error("Cancelled"));
          try {
            await replyPromise;
          } catch {
            // The waiter was intentionally rejected above; the tool result reports cancellation.
          }
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }
        const requestText = reason === "interview_request"
          ? formatChildOrchestratorMessage("interview", metadata, formatSupervisorInterviewRequest(supervisorInterview!, typeof params.message === "string" ? params.message : undefined))
          : formatChildOrchestratorMessage("ask", metadata, params.message as string);
        const sendResult = await connectedClient.send(sendTo, {
          messageId: questionId,
          text: requestText,
          expectsReply: true,
        });
        if (!sendResult.delivered) {
          const errorText = sendResult.reason ?? "Session may not exist or has disconnected.";
          rejectReplyWaiter(state, new Error(`Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}`));
          if (replyPromise) {
            try {
              await replyPromise;
            } catch {
              // The waiter was already rejected above. Keep the delivery failure as the only error here.
            }
          }
          return {
            content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
            details: { error: true },
          };
        }
        pi.appendEntry("intercom_sent", {
          to: metadata.orchestratorTarget,
          message: {
            text: reason === "interview_request" ? requestText : params.message,
            reason,
            ...(reason === "interview_request" ? { interview: supervisorInterview } : {}),
          },
          messageId: sendResult.id,
          timestamp: Date.now(),
          subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
        });
        const replyMessage = await replyPromise;
        const replyText = replyMessage.content.text;
        const replyAttachments = replyMessage.content.attachments?.length
          ? formatAttachments(replyMessage.content.attachments)
          : "";
        const structuredReply = reason === "interview_request" ? parseStructuredSupervisorReply(replyText, supervisorInterview!) : undefined;
        pi.appendEntry("intercom_received", {
          from: metadata.orchestratorTarget,
          message: { text: replyText, attachments: replyMessage.content.attachments },
          messageId: replyMessage.id,
          timestamp: replyMessage.timestamp,
          subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
        });
        return {
          content: [{ type: "text", text: `**Reply from supervisor:**\n${replyText}${replyAttachments}` }],
          details: structuredReply
            ? structuredReply.value !== undefined
              ? { structuredReply: structuredReply.value }
              : { structuredReplyParseError: structuredReply.error }
            : {},
        };
      } catch (error) {
        rejectReplyWaiter(state, toError(error));
        if (replyPromise) {
          try {
            await replyPromise;
          } catch {
            // The waiter is cleanup-only on this path. The real failure is the one from the outer catch.
          }
        }
        return {
          content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }
    },
    renderCall(args, theme) {
      const reason = typeof args.reason === "string" ? args.reason : "contact";
      const messagePreview = previewText(args.message, 96);
      const interview = args.interview && typeof args.interview === "object" ? args.interview as { title?: unknown } : undefined;
      let text = theme.fg("toolTitle", theme.bold("contact_supervisor "));
      text += theme.fg(reason === "need_decision" ? "warning" : reason === "progress_update" ? "muted" : "accent", reason);
      if (typeof interview?.title === "string" && interview.title.trim()) {
        text += " " + theme.fg("accent", interview.title.trim());
      }
      if (messagePreview) {
        text += "\n  " + theme.fg("dim", messagePreview);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Waiting for supervisor..."), 0, 0);
      }
      const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string; structuredReplyParseError?: string } | undefined;
      const textContent = firstTextContent(result);
      const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
      const parseWarning = typeof details?.structuredReplyParseError === "string";
      let text = failed
        ? theme.fg("error", "✗ ")
        : parseWarning
          ? theme.fg("warning", "⚠ ")
          : theme.fg("success", "✓ ");
      text += theme.fg(failed ? "error" : "text", textContent);
      if (parseWarning) {
        text += "\n" + theme.fg("warning", `Structured reply parse issue: ${details.structuredReplyParseError}`);
      }
      return new Text(text, 0, 0);
    },
  });
}
