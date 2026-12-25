/**
 * A harness's mark (`HARNESS_BRAND_MARK` in `@oncue/client`): OnCue's plain
 * terminal shape for every harness, whose name is always written beside it.
 */
import { HARNESS_BRAND_MARK } from "@oncue/client";
import type { RuntimeId } from "@oncue/protocol";
import { BRAND_MARK_COMPONENT } from "@/components/brand/icons";
import { cn } from "@/lib/utils";

function Mark({ id, className }: { id: RuntimeId; className: string }) {
  const Drawn = BRAND_MARK_COMPONENT[HARNESS_BRAND_MARK[id]];
  return <Drawn className={className} />;
}
/** `box` centres the mark in a square so names line up whatever the mark's shape. */
export function HarnessMark({
  id,
  className,
  box,
}: {
  id: RuntimeId;
  className: string;
  box?: string;
}) {
  if (box === undefined) {
    return <Mark id={id} className={className} />;
  }
  return (
    <span className={cn("flex shrink-0 items-center justify-center", box)}>
      <Mark id={id} className={className} />
    </span>
  );
}
