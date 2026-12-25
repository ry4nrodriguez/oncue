import { anthropicMessagesShape } from "./anthropic-messages";
import { googleGenerateContentShape } from "./google-generate-content";
import { openaiResponsesShape } from "./openai-responses";
import type { WireShape, WireShapeId } from "./shape";

export const WIRE_SHAPES: Readonly<Record<WireShapeId, WireShape>> = {
  "anthropic-messages": anthropicMessagesShape,
  "openai-responses": openaiResponsesShape,
  "google-generate-content": googleGenerateContentShape,
};

export {
  parseWireShapeId,
  type RunRule,
  type ShapeEnforcement,
  type ShapeRefusal,
  type ShapeRoute,
  WIRE_SHAPE_IDS,
  type WireShape,
  type WireShapeId,
} from "./shape";
