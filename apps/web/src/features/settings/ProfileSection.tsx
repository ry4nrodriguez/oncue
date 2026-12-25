/**
 * Settings, Profile: who is signed in, read-only. Profile changes go through
 * Clerk's verification flows (an unverified email change could take over an
 * account). There is no delete-account control; record 05 owns that policy.
 */

import { GROUP } from "@/components/ui/button-classes";
import { Avatar } from "@/features/auth/Avatar";
import { useProfile } from "@/features/auth/profile";
import { cn } from "@/lib/utils";

function Row({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <span className="shrink-0 text-[13px] text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-[13px] text-text">
        {value === null || value.length === 0 ? (
          // Named rather than blank, which would read as a failure to load.
          <span className="text-faint">Not set</span>
        ) : (
          value
        )}
      </span>
    </div>
  );
}

/** Providers arrive as lowercase slugs; this is display only. */
function providerLabel(provider: string | null): string | null {
  if (provider === null) {
    return null;
  }
  return provider === "github" ? "GitHub" : provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function ProfileSection() {
  const profile = useProfile();

  return (
    <div className="h-full overflow-y-auto px-4 pt-12 pb-10 sm:px-8">
      <div className="mx-auto max-w-[760px]">
        <h1 className="font-semibold text-[20px] text-text tracking-tight">Profile</h1>

        <div className={cn(GROUP, "mt-6 divide-y divide-border")}>
          <div className="flex items-center gap-3 px-4 py-3">
            <Avatar
              imageUrl={profile.imageUrl}
              initials={profile.initials}
              name={profile.name}
              className="size-10 text-[13px]"
            />
            <div className="min-w-0">
              <p className="truncate font-medium text-[13px] text-text">{profile.name}</p>
              <p className="truncate text-[12px] text-faint">
                {profile.email ?? "No email on file"}
              </p>
            </div>
          </div>
          <Row label="Name" value={profile.name} />
          <Row label="Username" value={profile.username} />
          <Row label="Email" value={profile.email} />
          <Row label="Signed in with" value={providerLabel(profile.provider) ?? "Email"} />
        </div>
      </div>
    </div>
  );
}
