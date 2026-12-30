/** Another page could lay its own picture over this one and borrow the person's clicks and passkey. */
export const framed = (win: { top: unknown; self: unknown } = window): boolean => win.top !== win.self;
