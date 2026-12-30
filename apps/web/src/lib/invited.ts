/** Who has been asked into the group on screen and has not yet joined, by name: for the line in its chat. */
import { createContext } from "react";

export const InvitedNames = createContext<readonly string[]>([]);
