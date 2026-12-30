/** What is left of a group's page once the reader is out of the group. Nothing of the group is on it. */
import { useDeparture } from "./departure.ts";
import { Glyph, Status } from "./parts.tsx";
import { CHECKING, LEFT_LINE, leftTitle, REMOVED_LINE, REMOVED_TITLE } from "./words.ts";
import "./leaving.css";

export function Departed({ groupId, name }: { groupId: string; name: string }) {
  const departure = useDeparture(groupId);
  if (departure === "sending") return <div className="departed"><Status>{CHECKING}</Status></div>;
  // Access gone after the reader pressed Leave: they are out, whether or not the answer arrived.
  const left = departure !== null;
  return (
    <div className="departed" role="status">
      <Glyph name={left ? "leave" : "info"} size={34} width={1.1} />
      <h1>{left ? leftTitle(name) : REMOVED_TITLE}</h1>
      <p>{left ? LEFT_LINE : REMOVED_LINE}</p>
      <a className="link" href="#/">Back to groups</a>
    </div>
  );
}
