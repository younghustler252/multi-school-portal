import { PersonAvatar, type PersonAvatarSize } from "@/components/ui/person-avatar";
import type { PersonName } from "@/lib/people";
import { avatarGroupSplit } from "@/lib/people";
import { cn } from "@/lib/utils";

export interface AvatarGroupPerson extends PersonName {
	id: string;
	photoUrl?: string | null;
}

interface AvatarGroupProps {
	people: AvatarGroupPerson[];
	/** Most slots to draw, including the "+N" tile. Default 4. */
	max?: number;
	size?: Extract<PersonAvatarSize, "xs" | "sm" | "md">;
	/** Names the group for screen readers: "Class teachers". The names themselves are listed after it. */
	label: string;
	className?: string;
}

const OVERLAP = { xs: "-space-x-1.5", sm: "-space-x-2", md: "-space-x-2.5" } as const;
const TILE = { xs: "size-6 text-[10px]", sm: "size-8 text-xs", md: "size-10 text-sm" } as const;

/** Overlapping avatars with a "+N" tile. Presentation only: pass the people, it decides nothing about who may be shown. */
export function AvatarGroup({ people, max = 4, size = "sm", label, className }: AvatarGroupProps) {
	const { shown, overflow } = avatarGroupSplit(people.length, max);
	const names = people.map((p) => [p.firstName, p.lastName].filter(Boolean).join(" ")).filter(Boolean);

	return (
		<div role="group" aria-label={names.length ? `${label}: ${names.join(", ")}` : label} className={cn("flex items-center", OVERLAP[size], className)}>
			{people.slice(0, shown).map((p) => (
				<PersonAvatar key={p.id} firstName={p.firstName} lastName={p.lastName} photoUrl={p.photoUrl} size={size} className="ring-2 ring-background" />
			))}
			{overflow > 0 && (
				<span aria-hidden="true" className={cn("tabular grid place-items-center rounded-full bg-muted font-semibold text-muted-foreground ring-2 ring-background", TILE[size])}>
					+{overflow}
				</span>
			)}
		</div>
	);
}
