/** Which of the five tabs an address of a group belongs to. Chat and the map are the room and have none. */
import type { Section } from "../../lib/group-stage.ts";
import type { Tab } from "../Group.tsx";

const SECTIONS: Record<Tab, Section | null> = {
  chat: null, map: null,
  vault: "money", funding: "money",
  mandate: "decisions", preferences: "decisions", moves: "decisions",
  strategies: "strategies",
  activity: "activity",
  members: "members",
};
export const sectionOf = (tab: Tab): Section | null => SECTIONS[tab];
