/** The group a tab is drawn for: what the frame already knows, so that no tab reads it again. */
import { createContext, useContext } from "react";
import type { ChatEvent } from "@sync-stellar/schemas";
import type { Choice } from "../../lib/asset-groups-setup.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import type { Resource } from "../../lib/hooks.ts";
import type { StreamState } from "../../lib/stream.ts";
import type { Member, Names } from "../../types.ts";
import type { useAssetGroup } from "../asset-groups/Page.tsx";
import type { Tab } from "../Group.tsx";

export interface GroupPageState {
  groupId: string;
  tab: Tab;
  me: string;
  name: string;
  members: readonly Member[];
  names: Names;
  colours: ReadonlyMap<string, number>;
  events: readonly ChatEvent[];
  stream: StreamState;
  people: PeopleLive | undefined;
  isCreator: boolean;
  /** The group itself, as the server answered. */
  detail: Pick<Resource<unknown>, "data" | "error" | "loading">;
  asset: ReturnType<typeof useAssetGroup>;
  /** What the maker is about to set it up to hold, while it is not set up. */
  choice: Choice | null;
  /** Made to hold coins and not set up yet. */
  held: boolean;
  /** Moves whenever an event of one of these kinds arrives. */
  revision: (...kinds: ChatEvent["kind"][]) => string;
}

export const GroupPageContext = createContext<GroupPageState | null>(null);

export function useGroupPage(): GroupPageState {
  const page = useContext(GroupPageContext);
  if (!page) throw new Error("Not inside a group's page.");
  return page;
}
