/** Where a group's "Add money" leads to another chain: the row that offers it, and the sheet it opens. */
import { Sheet } from "../../ui/Sheet.tsx";
import { Icon } from "../../ui/icons.tsx";
import { GroupFromChain, type GroupFromChainProps } from "./GroupFromChain.tsx";
import { useFromChain } from "./useFromChain.ts";
import "../../styles/from-chain.css";

/** Shown only where the server offers a chain, or a transfer is open. */
export function GroupChainChoice({ groupId, member }: { groupId: string; member: string }) {
  const state = useFromChain(member || null);
  if (!state.shown) return null;
  return <a className="chain-choice" href={`#/g/${groupId}/funding?chain`}>From another chain<Icon name="right" size={18} /></a>;
}

export function GroupChainSheet(props: GroupFromChainProps) {
  return (
    <Sheet title="Add from another chain" onClose={props.onClose} onBack={() => { location.hash = `#/g/${props.groupId}/funding`; }}>
      <GroupFromChain {...props} />
    </Sheet>
  );
}
