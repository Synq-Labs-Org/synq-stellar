/** One screen that fails must not take the top bar, the money actions or the other screens with it. */
import { Component, type ReactNode } from "react";

export class ViewBoundary extends Component<{ at: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  // A new address is a new try, so a failure does not follow the reader. The screens themselves stay mounted.
  override componentDidUpdate(before: { at: string }): void {
    if (before.at !== this.props.at && this.state.failed) this.setState({ failed: false });
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="notice notice-error" role="alert">
        <p><strong>This screen could not be shown.</strong> The other screens still work. Check the current state before repeating anything you just did.</p>
        <button type="button" onClick={() => this.setState({ failed: false })}>Try again</button>
      </div>
    );
  }
}
