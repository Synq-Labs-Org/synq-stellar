/**
 * What Sync says when somebody asks how it works. The app shows `text` word for word, so every sentence here is checked
 * against the code: test/knowledge holds the lines that prove each entry and fails when one of them changes. Read
 * docs/assistant/HELP.md before adding or changing one.
 */
import type { SCREENS } from "../shapes/index.ts";
import { days, hours, NUMBERS as N } from "./numbers.ts";

export interface Entry {
  /** Never used again for something else. */
  readonly id: string;
  readonly title: string;
  readonly text: string;
  /** What in the app the words hang on. */
  readonly dependsOn: string;
  /** When the words were last read against the code. */
  readonly checkedOn: string;
  /** The page to offer beside the words. */
  readonly screen?: (typeof SCREENS)[number];
}

const CHECKED = "2026-12-25";
const entry = (id: string, title: string, dependsOn: string, text: string, screen?: Entry["screen"]): Entry =>
  ({ id, title, text, dependsOn, checkedOn: CHECKED, ...(screen ? { screen } : {}) });

export const ENTRIES: readonly Entry[] = [
  /* ---- what Sync is ---- */
  entry("sync.test-version", "This is a test version", "the test network",
    "This is a test version of Sync on the Stellar test network. The coins have no value. Do not send real money to any address you see here."),
  entry("sync.no-phone-app", "There is no phone app", "platforms",
    "There is no phone app. Sync runs in a web browser."),
  entry("sync.who-can-sign", "Who can move your money", "passkeys, the lending agent",
    "Only your passkeys can sign for your own account. Sync cannot, and holds no private key of yours. A group's money is different in one way: within the rules its members signed, the group's lending agent may lend it to the listed pools and bring it back."),
  entry("sync.privacy", "What is private and what is public", "chat storage, the ledger",
    "Chats are stored on Sync's server and are not end-to-end encrypted. Payments are on a public ledger: anyone can look up both addresses, the coin, the amount and the fee, and what an address or a group's vault holds. Names are not on it. A note on a money request is not part of any payment.", "PEOPLE"),

  /* ---- account and passkeys ---- */
  entry("account.lost-passkeys", "If you lose your passkeys", "passkeys, email sign-in",
    "If you lose every passkey, you lose access to the money in your account, and nobody can restore it. A passkey that your device copies to your other devices may still be on one of them. Signing in by email can bring back your profile and chats, not the money.", "SECURITY"),
  entry("account.second-passkey", "A second passkey", "passkey rules",
    "You can add a second passkey, on another device or security key, so that losing one does not lock you out. An account has at most two. Either one alone can sign in and approve payments, so whoever can unlock either device can spend everything until that passkey is removed. Look after both with the same care.", "ACCOUNT"),
  entry("account.replace-passkey", "Removing or replacing a passkey", "passkey replacement",
    "A passkey cannot simply be deleted. It is replaced: you add a new one and then remove the old one, and a passkey that stays signs both steps. So you need two working passkeys on your account before you can remove one. Until the last step is confirmed the old one still works. After it, your other devices are signed out.", "ACCOUNT"),
  entry("account.signing-in", "Signing in moves no money", "sign-in methods, approvals",
    "Signing in never moves money. Money in your own account moves only when you approve that exact action with a passkey. An email address or a wallet you sign in with cannot approve payments or replace a lost passkey.", "SECURITY"),
  entry("account.email-code", "Sign-in codes by email", "email sign-in",
    `Where this server has email sign-in switched on, it sends a six-digit code. The code works once, for ${N.emailCodeSecs / 60} minutes, in the browser that asked for it, and you get ${N.emailCodeAttempts} tries. Enter it only in Sync, where you asked for it.`),
  entry("account.sessions", "Where you are signed in", "sessions",
    `A sign-in lasts ${hours(N.sessionSecs)}. The Security page shows where you are signed in. There you can end any other sign-in, or sign out of every device. Signing out never changes your wallet or passkeys on the network.`, "SECURITY"),
  entry("account.last-way-in", "Your last way to sign in", "sign-in methods",
    "You can never remove your only way to sign in. Add another one first. Removing an email address or a wallet from sign-in ends your other sessions.", "SECURITY"),
  entry("account.no-secrets", "Nobody needs your secrets", "passkeys, email sign-in",
    "Sync holds no private key of yours and never needs one from you. Enter a sign-in code only in Sync, where you asked for it. Treat anybody who asks you for a code, a key or a recovery phrase as a thief."),
  entry("account.wallet-later", "When your money account is made", "lazy account creation",
    "Signing up makes no wallet. You set one up when you want to hold or move money, and your first payment finishes creating it on the network if it is not there yet.", "ACCOUNT"),
  entry("account.two-profiles", "Two profiles", "sign-in methods",
    "An email address or wallet that already signs in to one Sync profile cannot be added to another. Each profile keeps its own account and money.", "SECURITY"),
  entry("account.username", "Usernames", "usernames",
    `A username is ${N.usernameMin} to ${N.usernameMax} characters: small letters, digits and underscore, starting with a letter. You choose it once. Some names are kept back.`),

  /* ---- when something has gone wrong ---- */
  entry("help.lost-device", "Your phone or computer is gone", "sessions, passkey replacement",
    "Sign in on another device. On the Security page, end the sign-in of the lost one. Ending a sign-in does not switch off its passkey: replace that passkey on your Account page. That takes a second passkey that you still have, and a new one.", "SECURITY"),
  entry("help.only-passkey-gone", "The lost device held your only passkey", "passkeys",
    "If your only passkey was on the lost device and was not copied to another of your devices, nobody can restore access to the money, not Sync either. Signing in by email, if you added one, still opens your profile and chats.", "SECURITY"),
  entry("help.wrong-address", "You sent money to the wrong place", "payment finality",
    "First see whether the payment reads Confirmed. A confirmed payment cannot be taken back, by you or by Sync. If you know who has the money, ask them to send it back. If nothing has been approved yet, you can still cancel the payment.", "PAYMENT"),
  entry("help.pushed-to-sign", "Somebody made you approve something", "payments, sessions, passkeys, group pause",
    "A confirmed payment cannot be undone. Approve nothing more for that person. Look through your payments to see what went through. On the Security page, end any sign-in you do not recognise and check how you sign in. On your Account page, check that every passkey is yours. If a group is at risk, any one member named in its rules can pause it.", "SECURITY"),
  entry("help.unknown-passkey", "A passkey you did not make", "passkey rules",
    "A passkey on your account that you did not make can spend everything in it. Replace it at once on your Account page, signing with your own passkey. You need another working passkey and a new one to replace it with. If it is only listed as not added yet, do not add it.", "ACCOUNT"),
  entry("help.shared-code", "You gave somebody a sign-in code", "email sign-in, sessions",
    "Somebody with your code may be signed in to your profile and able to read your chats. A code cannot approve a payment with your passkey. On the Security page, end every other sign-in and check the email address and wallets listed there. If you had not set up your money account yet, check on your Account page that no passkey there is somebody else's.", "SECURITY"),

  /* ---- sending and receiving ---- */
  entry("send.how", "Sending money", "payments",
    "You can pay a contact by name, or any Stellar address, in XLM or USDC. You see the exact fee before you approve, and you can set the most you will pay in fees. On the test network that fee can be several times what the network itself charges.", "SEND"),
  entry("send.final", "A payment cannot be taken back", "payment finality",
    "A confirmed payment cannot be taken back, by you or by Sync. Check every character of an address: money sent to a wrong one does not come back. Before a payment is approved you can still cancel it.", "SEND"),
  entry("send.unknown", "If you are not sure a payment went through", "payment states",
    "If it is not known whether a payment went through, do not send it again. It is looked up on the ledger and updates by itself. A payment is done only when it reads Confirmed.", "PAYMENT"),
  entry("send.new-address", "New addresses and memos", "payment refusals",
    "An account that does not exist on the network yet can only be opened with at least 1 XLM, which you choose on purpose. Some addresses ask for a memo. Sync cannot add one, so it refuses the payment rather than let the money be lost.", "SEND"),
  entry("send.requests", "Asking somebody for money", "payment requests",
    `Asking for money takes nothing. The other person decides, pays with their own approval, or declines. You can ask only your contacts. A request ends after ${days(N.requestDefaultSecs)} unless another time is set, from ${hours(N.requestMinSecs)} to ${days(N.requestMaxSecs)}. You can cancel your request while no payment of it is being checked.`, "REQUEST"),
  entry("send.receive", "Receiving money", "the receiving page",
    "Your receiving page shows your address only after the server has checked it. It is an address on the test network, so only test coins belong there.", "RECEIVE"),
  entry("send.outside-wallets", "Paying from an outside wallet", "linked wallets",
    "Where this server allows it, you can link an outside Stellar wallet and pay from it. A linked wallet can pay, but it cannot open or recover anything in Sync.", "WALLETS"),
  entry("send.other-chains", "Other chains and other coins", "arrival routes",
    "Sync holds only XLM, USDC and EURC, on Stellar. Money from another chain can arrive only as USDC, and only while this server has a route for it switched on. When it has one, adding money in your wallet shows \"From another chain\". If you do not see that, it is off: send nothing from another chain."),

  /* ---- swaps ---- */
  entry("swap.how", "Swapping coins", "swaps",
    `A swap changes XLM into USDC, or back, in your own account, through one pool. It works only where this server has swaps switched on. You choose how much less than the quote you accept, up to ${N.maxSlippageBps / 100}%. If the price moves past that, nothing is exchanged.`, "SWAP"),
  entry("swap.refused", "Why a swap may be refused", "swap price checks",
    `A swap is refused when the pool's price is more than ${N.swapDeviationBps / 100}% away from the price sources, or when a price is too old or cannot be read. This does happen on the test network, so a swap may not be possible.`, "SWAP"),

  /* ---- groups ---- */
  entry("group.joining", "Joining a group", "group invitations",
    "Joining a group gives you its chat. It takes no money. You join only when you accept the invitation.", "PEOPLE"),
  entry("group.size", "How many people fit in a group", "group limit",
    `A group holds at most ${N.maxMembers} people.`, "GROUP_MEMBERS"),
  entry("group.ownership", "What you own in a group", "shares",
    "You own a part of everything the group holds, not the exact coins you put in. If the total falls, every part falls alike. Someone who joins later pays today's value for their part, so they get no share of earlier gains.", "GROUP_MONEY"),
  entry("group.maker", "The person who made the group", "group roles",
    "The person who made a group has no extra power over its money. They invite people and set the group up, and before it is set up only they can remove somebody from the chat. Rules about money need signatures.", "GROUP_MEMBERS"),
  entry("group.coins", "What a group holds", "group set-up",
    "A group made for coins holds USDC, XLM or both. That is chosen when it is set up and cannot be changed afterwards.", "GROUP_MONEY"),
  entry("group.kinds", "The two kinds of group", "both vault kinds",
    "There are two kinds of group money. The newer kind holds USDC, XLM or both. The earlier kind is one USDC pool; recurring buys and written preferences belong only to it, and only a one-person pool of that kind can borrow.", "GROUP_MONEY"),
  entry("group.rules", "How a group agrees its rules", "rules activation",
    "Money rules take effect only after every person they name has signed, and every current member who still has a share. One person, one signature, whatever their share. Agreeing in the chat counts for nothing. A signature given for one proposal does not count for a changed one.", "GROUP_RULES"),
  entry("group.outside-rules", "Removing somebody from the rules", "rules activation",
    `A member who holds a share cannot be dropped from the rules unless they sign the new ones. In a group for coins, somebody who is already outside the rules, still has a share and has not signed can delay new rules by ${days(N.outsideHolderWaitSecs)}, but cannot block them.`, "GROUP_RULES"),
  entry("group.former-holder", "Somebody who left the rules still holds shares", "payout of a former holder",
    `In a group for coins, while somebody outside the rules holds shares and has not signed them, the group pays no expenses. After ${days(N.formerPayoutWaitSecs)} any member named in the rules can have them paid out: their share of each coin, to their own address and nowhere else.`, "GROUP_MONEY"),
  entry("group.first-deposit", "The first deposit", "minimum deposit",
    `The first deposit into a group for coins must be at least ${N.minFirstDepositAtoms / 10_000_000} USDC or ${N.minFirstDepositAtoms / 10_000_000} XLM, or ${N.minFirstDepositAtoms / 10_000_000} EURC in a euro group.`, "ADD_MONEY"),
  entry("group.one-coin", "Adding one coin to a group with both", "priced deposit",
    "In a group holding both coins you can add both together, which needs no price. While the group holds none of one coin, the Add money page also offers the other coin alone, without a price. Once it holds both, one coin alone is offered only where the server and the group's signed rules allow adding at a price. That is for testing only, and a wrong price can move value between members.", "ADD_MONEY"),
  entry("group.remove-from-chat", "Removing somebody from the chat", "member removal",
    "Removing somebody from a group's chat moves no money. Before the group is set up only its maker can. Afterwards only a person named in the rules in force can remove somebody the rules no longer name, who has nothing in the group or on its way. “Remove from group” is in that person’s entry on the group’s Members page.", "GROUP_MEMBERS"),
  entry("group.leave-chat", "Leaving a group's chat", "leaving a chat",
    "Leaving a group's chat is not the same as taking your money out. It is refused while anything of yours is still in the group or on its way. “Leave group” is on the group’s Members page, under the list.", "GROUP_MEMBERS"),
  entry("group.held-shares", "Shares in a group you are no longer in", "held shares",
    "If you are no longer in a group's chat but still hold shares in its coins, the group is listed among those where you still have money. You can look and take your money out, nothing more.", "HELD_SHARES"),

  /* ---- getting money out ---- */
  entry("exit.anytime", "Taking your money out", "exits from a coin group",
    "In a group for coins you can take your share out whenever you want. Nobody has to agree, it needs no price and no agent, and it works when the group is paused or its rules have expired. You are paid your share of each coin; nothing is sold. If money is lent out, part of it may take longer.", "LEAVE"),
  entry("exit.both-coins", "What you get back", "exits in kind",
    "Leaving now gives you your share of what the group holds, in those coins. In a group with both coins you get some of each; you cannot choose only one.", "LEAVE"),
  entry("exit.waiting", "Waiting for lent money", "queued withdrawals",
    `If the money is lent out, you can queue a withdrawal and wait at most ${days(N.maxRedeemSecs)}, or bring the part you lack back from a pool with your own approval. A queued request is not a payment yet, and you can cancel it.`, "LEAVE"),
  entry("exit.stuck-pool", "A lending pool cannot pay", "giving up a part",
    "If a lending pool cannot pay, or cannot be read, you can give up that part by name and take the rest now. What you give up stays with the others and you cannot get it back. Nothing is given up unless you tick it.", "LEAVE"),
  entry("exit.debt", "A pool that owes a loan", "the earlier vault",
    "In the earlier kind of group with one USDC pool, a loan the pool owes has to be repaid before you can take your part out as it is held. Only a one-person pool can borrow.", "REPAY"),
  entry("exit.fees-allowance", "Getting out has its own allowance", "sponsor pools",
    "Leaving, pausing, stopping the agent and changing a passkey draw on their own daily allowance of network fees that Sync pays, so other use cannot spend it. The allowance is limited and starts again each day (UTC)."),
  entry("exit.without-server", "If Sync's server is gone", "self-paid exit",
    "The contracts accept your exit whoever pays the network fee. But your passkey signs only on Sync's own web address, so that page still has to load. Doing it without the server takes technical steps and has not been tried with a real passkey."),
  entry("safety.pause", "Pausing a group or stopping its agent", "pause and revoke",
    "Any one member named in the rules can pause the group or stop its agent, with one signature of their own, no share needed. Starting again needs new rules signed by the members. Paused does not mean locked in: you can still leave.", "PAUSE"),
  entry("safety.stop-is-not-return", "Stopping the agent does not bring money back", "revoke",
    "Stopping the agent prevents new moves. It does not bring lent money back: that stays in the pool until somebody leaves with their part of it, or new rules let the agent move it again.", "STOP_AGENT"),

  /* ---- agent, lending, recurring buys ---- */
  entry("agent.what", "What the group's agent can do", "agent authority",
    "The group's agent is a program with its own limited key. Within the rules the members signed it can lend the group's money to the listed pools and bring it back. The rules may also name one expense address with its own limits. It cannot send money to anyone of its own choosing.", "GROUP_RULES"),
  entry("agent.timing", "When the agent acts", "asset agent",
    `In a group for coins, where this server runs the agent, it looks about every ${N.agentIntervalMs / 1000} seconds. It first brings back the cash the rules say to keep ready, then lends what is over, one step at a time. It does not pay expenses by itself.`, "GROUP_ACTIVITY"),
  entry("agent.earlier-kind", "The agent in the earlier kind of group", "the earlier agent",
    "In the earlier kind of group with one USDC pool, the agent acts only when a member asks it to run. It does not watch by itself.", "GROUP_ACTIVITY"),
  entry("agent.holding", "Why the agent does nothing", "hold reasons",
    "Doing nothing is a normal answer. The agent holds when there is nothing above the cash to keep ready, when the signed limits are used up, when the group is paused or its rules have ended, or when it cannot read what it needs.", "GROUP_ACTIVITY"),
  entry("agent.not-the-assistant", "Sync's assistant is not the agent", "assistant tools",
    "Sync's assistant and a group's lending agent are different things. The assistant has no way to sign or send anything. Leaving, pausing, stopping the agent, repaying and removing a passkey never need it."),
  entry("assistant.draft-check", "Check a form before you sign", "assistant drafts",
    "A form the assistant prepares creates nothing. Check every field before you approve or sign it."),
  entry("assistant.what-it-is", "What Sync's AI is", "the AI service",
    "Sync's AI is a computer program, not a person. To answer, it sends your question and what is needed for the answer to an outside AI service. Which service that is can change, so the app does not name it."),
  entry("assistant.switch-off", "Turning Sync's AI off", "assistant switches",
    "You can turn Sync's AI off for yourself at any time. Any member of a group can also switch it off for the whole group."),
  entry("assistant.withdraw-consent", "Taking your yes back", "assistant consent",
    "You can take your yes back at any time, even after leaving the group. Doing so ends your open questions there and stops Sync from reading your words in it."),
  entry("lending.risk", "Lending can lose money", "lending pools",
    "Lending can lose money. A pool can run short of cash or take a loss, and everyone in the group shares it. Nobody pays it back.", "GROUP_STRATEGIES"),
  entry("lending.rate", "What a rate means", "lending rates",
    "A rate shown is what the pool paid lately. It is not a promise of what comes next.", "GROUP_STRATEGIES"),
  entry("lending.usdc", "USDC and dollars", "price rules",
    "Sync counts USDC as USDC. It does not promise that one USDC is worth one dollar."),
  entry("recurring.how", "Recurring buys", "recurring buys",
    "Recurring buys belong to the earlier kind of group. Every member approves the exact terms before anything runs. Any member can stop one at once. A missed purchase is not made up later, and new group rules end it.", "STOP_RECURRING"),

  /* ---- people and chat ---- */
  entry("people.contacts", "Adding people", "contacts and invite links",
    `You add people by their exact username or with a personal invite link. A link works for ${N.inviteLinkDays} days and for up to ${N.inviteLinkPeople} people, and a new one ends the old one. You become contacts only when the request is accepted.`, "PEOPLE"),
  entry("people.blocking", "Blocking somebody", "blocking",
    "Blocking stops new messages, contact requests and money requests between you. It does not take anyone out of a group you share.", "PEOPLE"),
  entry("people.erase", "Erasing a message", "erasing",
    "The server can erase the words of your own message: they are removed for good and the message stays in its place, marked as removed. Open the menu on your own message and choose Erase. What somebody has already read or copied cannot be taken back."),

  /* ---- business ---- */
  entry("business.checkout-link", "A checkout link", "checkout links",
    "A checkout link lets anyone pay that invoice once. It is shown only once, when it is made. If it is lost, make a new one and revoke the old one.", "BUSINESS"),
  entry("business.invoice-change", "Correcting an issued invoice", "invoices",
    "An issued invoice is not edited. Void it and make a corrected one. Voiding stops its checkout links from starting payments, but does not cancel money already sent.", "BUSINESS"),
  entry("business.invoice-time", "How long an invoice stays open", "invoices",
    `An invoice ends after ${days(N.invoiceDefaultSecs)} unless another time is set, from ${hours(N.invoiceMinSecs)} to ${days(N.invoiceMaxSecs)}.`, "BUSINESS"),
  entry("business.invoice-paid", "When an invoice reads as paid", "invoices",
    "An invoice reads as paid only after a confirmed payment on the ledger settles it. A payment that does not match waits as an exception until the business accepts or handles it.", "BUSINESS"),
  entry("business.refunds", "Recording a refund", "refunds",
    "Recording a refund sends no money. A refund is recorded only once the ledger shows the money going back to who sent it.", "BUSINESS"),
];
