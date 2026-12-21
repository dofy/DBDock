import {
  Component,
  Suspense,
  lazy,
  useCallback,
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
  getComponent: () => LazyExoticComponent<ComponentType<P>>;
  retry: () => LazyExoticComponent<ComponentType<P>>;
}

export function createRetryableLazy<P>(
  name: string,
  importer: () => Promise<LazyModule<P>>,
): RetryableLazy<P> {
  let pending: Promise<LazyModule<P>> | null = null;

  const invokeImport = (): Promise<LazyModule<P>> => {
    if (import.meta.env.DEV) {
      const hook = (globalThis as { __dbdockLazyHook?: LazyTestHook }).__dbdockLazyHook;
      if (hook) return hook(name, importer) as Promise<LazyModule<P>>;
    }
    return importer();
  };

  const load = (): Promise<LazyModule<P>> => {
    if (!pending) {
      pending = invokeImport().catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };

  let Current = lazy(load);

  return {
    load,
    preload() {
      void load().catch(() => {});
    },
    getComponent() {
      return Current;
    },
    retry() {
      pending = null;
      Current = lazy(load);
      return Current;
    },
  };
}

interface LazyErrorBoundaryProps {
  title: string;
  description: string;
  retryLabel: string;
  closeLabel?: string;
  className?: string;
  onRetry: () => void;
  onClose?: () => void;
  onError?: (error: unknown) => void;
  children: ReactNode;
}

interface LazyErrorBoundaryState {
  error: unknown;
}

export class LazyErrorBoundary extends Component<LazyErrorBoundaryProps, LazyErrorBoundaryState> {
  state: LazyErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): LazyErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }

  private handleRetry = () => {
    this.props.onRetry();
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      const { title, description, retryLabel, closeLabel, className, onClose } = this.props;
      return (
        <div className={className ?? "session connecting-workspace"}>
          <div className="connecting-content" role="alert">
            <strong>{title}</strong>
            <span>{description}</span>
            <div className="row">
              <button type="button" className="primary" onClick={this.handleRetry}>
                {retryLabel}
              </button>
              {onClose && closeLabel && (
                <button type="button" onClick={onClose}>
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
  retryLabel: string;
  closeLabel?: string;
  className?: string;
  fallback?: ReactNode;
  onClose?: () => void;
  onError?: (error: unknown) => void;
}

export function LazySlot<P extends object>({
  entry,
  componentProps,
  title,
  description,
  retryLabel,
  closeLabel,
  className,
  fallback = null,
  onClose,
  onError,
}: LazySlotProps<P>) {
  const [attempt, setAttempt] = useState(0);
  const handleRetry = useCallback(() => {
    entry.retry();
    setAttempt((value) => value + 1);
  }, [entry]);
  const LazyComponent = entry.getComponent();

  return (
    <LazyErrorBoundary
      title={title}
      description={description}
      retryLabel={retryLabel}
      closeLabel={closeLabel}
      className={className}
      onRetry={handleRetry}
      onClose={onClose}
      onError={onError}
    >
      <Suspense fallback={fallback}>
        <LazyComponent key={attempt} {...componentProps} />
      </Suspense>
    </LazyErrorBoundary>
  );
}
