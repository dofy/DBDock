import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";

type LazyModule<P> = { default: ComponentType<P> };
type LazyTestHook = (name: string, load: () => Promise<unknown>) => Promise<unknown>;

export interface RetryableLazy<P> {
  load: () => Promise<LazyModule<P>>;
  preload: () => void;
  createComponent: () => LazyExoticComponent<ComponentType<P>>;
  getResolved: () => ComponentType<P> | null;
  resetFailed: () => void;
}

export function createRetryableLazy<P>(
  name: string,
  importer: () => Promise<LazyModule<P>>,
): RetryableLazy<P> {
  let pending: Promise<LazyModule<P>> | null = null;
  let resolvedComponent: ComponentType<P> | null = null;

  const invokeImport = (): Promise<LazyModule<P>> => {
    if (import.meta.env.DEV) {
      const hook = (globalThis as { __dbdockLazyHook?: LazyTestHook }).__dbdockLazyHook;
      if (hook) return hook(name, importer) as Promise<LazyModule<P>>;
    }
    return importer();
  };

  const load = (): Promise<LazyModule<P>> => {
    if (!pending) {
      pending = invokeImport().then(
        (mod) => {
          resolvedComponent = mod.default;
          return mod;
        },
        (error) => {
          if (!resolvedComponent) pending = null;
          throw error;
        },
      );
    }
    return pending;
  };

  return {
    load,
    preload() {
      void load().catch(() => {});
    },
    createComponent() {
      return lazy(load);
    },
    getResolved() {
      return resolvedComponent;
    },
    resetFailed() {
      if (!resolvedComponent) pending = null;
    },
  };
}

function MountNotifier({ onMount }: { onMount: () => void }) {
  useEffect(() => {
    onMount();
  }, [onMount]);
  return null;
}

interface LazyErrorBoundaryProps {
  title: string;
  description: string;
  retryFailedDescription?: string;
  retryLabel: string;
  closeLabel?: string;
  closeErrorMessage?: string;
  className?: string;
  onRetry: () => boolean | void;
  onClose?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
  children: ReactNode;
}

interface LazyErrorBoundaryState {
  error: unknown;
  retryCount: number;
  closeError: string | null;
}

export class LazyErrorBoundary extends Component<LazyErrorBoundaryProps, LazyErrorBoundaryState> {
  state: LazyErrorBoundaryState = { error: null, retryCount: 0, closeError: null };

  static getDerivedStateFromError(error: unknown): Partial<LazyErrorBoundaryState> {
    return { error, closeError: null };
  }

  componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }

  private handleRetry = () => {
    if (this.props.onRetry() === true) return;
    this.setState((prev) => ({
      error: null,
      retryCount: prev.retryCount + 1,
      closeError: null,
    }));
  };

  private handleClose = () => {
    if (!this.props.onClose) return;
    this.setState({ closeError: null });
    void Promise.resolve()
      .then(() => this.props.onClose?.())
      .catch(() => {
        this.setState({
          closeError: this.props.closeErrorMessage ?? "Could not close this window.",
        });
      });
  };

  render() {
    if (this.state.error) {
      const {
        title,
        description,
        retryFailedDescription,
        retryLabel,
        closeLabel,
        className,
        onClose,
      } = this.props;
      const activeDescription =
        this.state.retryCount > 0 && retryFailedDescription
          ? retryFailedDescription
          : description;
      return (
        <div className={className ?? "session connecting-workspace"}>
          <div className="connecting-content" role="alert">
            <strong>{title}</strong>
            <span>{activeDescription}</span>
            {this.state.closeError && (
              <span className="field-error" role="status">
                {this.state.closeError}
              </span>
            )}
            <div className="row">
              <button type="button" className="primary" onClick={this.handleRetry}>
                {retryLabel}
              </button>
              {onClose && closeLabel && (
                <button type="button" onClick={this.handleClose}>
                  {closeLabel}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface LazySlotProps<P extends object> {
  entry: RetryableLazy<P>;
  componentProps: P;
  title: string;
  description: string;
  retryFailedDescription?: string;
  retryLabel: string;
  closeLabel?: string;
  closeErrorMessage?: string;
  className?: string;
  fallback?: ReactNode;
  onRetry?: () => boolean | void;
  onClose?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
  onMount?: () => void;
}

export function LazySlot<P extends object>({
  entry,
  componentProps,
  title,
  description,
  retryFailedDescription,
  retryLabel,
  closeLabel,
  closeErrorMessage,
  className,
  fallback = null,
  onRetry,
  onClose,
  onError,
  onMount,
}: LazySlotProps<P>) {
  const [slot, setSlot] = useState<{
    entry: RetryableLazy<P>;
    Component: ComponentType<P> | LazyExoticComponent<ComponentType<P>>;
    attempt: number;
  }>(() => ({
    entry,
    Component: entry.getResolved() ?? entry.createComponent(),
    attempt: 0,
  }));
  const active = slot.entry === entry
    ? slot
    : { entry, Component: entry.getResolved() ?? entry.createComponent(), attempt: 0 };
  if (slot.entry !== entry) setSlot(active);

  const handleRetry = useCallback(() => {
    if (onRetry?.() === true) return true;
    entry.resetFailed();
    setSlot((prev) => ({
      entry,
      Component: entry.getResolved() ?? entry.createComponent(),
      attempt: prev.attempt + 1,
    }));
  }, [entry, onRetry]);

  const ActiveComponent = active.Component;

  return (
    <LazyErrorBoundary
      title={title}
      description={description}
      retryFailedDescription={retryFailedDescription}
      retryLabel={retryLabel}
      closeLabel={closeLabel}
      closeErrorMessage={closeErrorMessage}
      className={className}
      onRetry={handleRetry}
      onClose={onClose}
      onError={onError}
    >
      <Suspense fallback={fallback}>
        <ActiveComponent key={active.attempt} {...componentProps} />
        {onMount && <MountNotifier onMount={onMount} />}
      </Suspense>
    </LazyErrorBoundary>
  );
}
