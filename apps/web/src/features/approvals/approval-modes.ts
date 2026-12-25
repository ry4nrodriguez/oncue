/**
 * The words and rules the browser shows for agent permissions (record 09,
 * "Agent permissions"). The rule itself is shared with the phone
 * (`@oncue/client`'s approvals module); this adds only what the browser's
 * timeline draws. The control plane decides every ask.
 */

import { unansweredWords } from "@oncue/client";
import type { ApprovalScope, ApprovalView } from "@oncue/protocol";

export {
  CATEGORY_LABEL,
  cardScopes,
  DENY_DESCRIPTION,
  effectiveMode,
  harnessAskLine,
  harnessAskLines,
  harnessAsksPermission,
  isPermissionCategory,
  MODE_CHOICES,
  type ModeChoice,
  modeChoice,
  openPermissionApproval,
  SCOPE_BUTTON,
  scopeDescription,
} from "@oncue/client";

const RESOLVED_PREFIX: Readonly<Record<ApprovalScope, string>> = {
  once: "Allowed once",
  session: "Allowed for this session",
  always: "Always allowed",
};

function lowerFirst(text: string): string {
  return text.length === 0 ? text : `${text[0]?.toLowerCase() ?? ""}${text.slice(1)}`;
}

/** The timeline's one folded line for a settled permission approval. */
export function settledLine(approval: ApprovalView): string {
  const what = lowerFirst(approval.title);
  if (approval.state === "approved") {
    return `${RESOLVED_PREFIX[approval.resolution?.scope ?? "once"]}: ${what}`;
  }
  if (approval.state === "rejected") {
    return `Denied: ${what}`;
  }
  return `${unansweredWords(approval)}: ${what}`;
}
