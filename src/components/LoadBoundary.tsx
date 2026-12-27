import { Component, Suspense, type ReactNode } from "react";

import { Modal } from "./Modal";

// A missing chunk or a render failure must leave the surrounding window,
// including Save and the quit confirmation, available to the user.
export class LoadBoundary extends Component<
  { children: ReactNode; onClose?: () => void; documentId?: number },
  { error: string | null; documentId?: number }
> {
  state = { error: null as string | null, documentId: this.props.documentId };

  // Recover when another document opens without remounting healthy grids.
  static getDerivedStateFromProps(props: { documentId?: number }, state: { documentId?: number }) {
    return props.documentId === state.documentId
      ? null
      : { documentId: props.documentId, error: null };
  }

  static getDerivedStateFromError(error: unknown) {
    return { error: String(error) };
  }

  render() {
    const { children, onClose } = this.props;
    const { error } = this.state;
    const message =
      error !== null ? (
        <p role="alert" className="p-4 text-sm text-red-700 dark:text-red-300">
          {error} Save your work before restarting CEESVEE.
        </p>
      ) : (
        <p role="status" className="p-4 text-sm text-zinc-500 dark:text-zinc-400">
          {onClose ? "Opening tool…" : "Loading…"}
        </p>
      );
    const fallback = onClose ? (
      <Modal title={error !== null ? "Tool unavailable" : "Loading"} onClose={onClose}>
        {message}
      </Modal>
    ) : (
      message
    );
    return error !== null ? fallback : <Suspense fallback={fallback}>{children}</Suspense>;
  }
}
