// Extract of zygstinct apps/agent-server/src/proactive/follow-up.ts at 854edecba: only FOLLOW_UP_ANSWER_MS, FOLLOW_UP_NAME_PARAMETER, FOLLOW_UP_TOPIC_PARAMETER, renderFollowUp.
/**
 * How long after it was queued the person's answer to the template still brings the follow-up. It is not the end of the person's day: a reminder someone asked for must not
 * vanish because they answered after midnight or the fire came late in the evening. After it, the follow-up is still written, and says it is late.
 */
export const FOLLOW_UP_ANSWER_MS = 72 * 3_600_000;

/** The template's body as approved in WhatsApp Manager (Marketing, English). The server never sends the body: Meta renders it from the two named parameters. */
export const FOLLOW_UP_BODY = "Hey {{name}}, got an update for you on {{topic}}. Want it?";

export const FOLLOW_UP_NAME_PARAMETER = "name";

export const FOLLOW_UP_TOPIC_PARAMETER = "topic";

export interface FollowUpParameter { name: string; value: string }

/** The rendered template text, for the context row (Meta's own rendering is what the person sees). */
export const renderFollowUp = (parameters: readonly FollowUpParameter[]): string =>
  parameters.reduce((text, parameter) => text.replace(`{{${parameter.name}}}`, () => parameter.value), FOLLOW_UP_BODY);
