import React, { Component, ErrorInfo, ReactNode } from 'react';
import { MEMORY_FALLBACK_FLAG } from '../lib/firebase';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<Props, State> {
  declare props: Readonly<Props>;

  public state: State = {
    hasError: false,
    errorMessage: '',
  };

  public static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: error?.message || 'Erreur inattendue',
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Erreur applicative capturée par ErrorBoundary:', error, errorInfo);
  }

  private handleReload = (useMemoryFallback: boolean) => {
    try {
      if (useMemoryFallback) {
        window.sessionStorage?.setItem(MEMORY_FALLBACK_FLAG, '1');
      }
    } catch {}
    window.location.reload();
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-100 flex items-center justify-center p-4 font-sans">
          <div className="bg-white border border-slate-200 rounded-3xl p-6 max-w-md w-full shadow-xl text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-amber-100 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto text-2xl">
              ☕
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-bold text-slate-900">
                Oups, un petit souci d'affichage est survenu
              </h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                Vos données sont en sécurité sur Firebase. Rechargez la page pour reprendre normalement.
              </p>
            </div>
            <div className="flex flex-col gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.handleReload(false)}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs uppercase tracking-wider transition-colors cursor-pointer"
              >
                Recharger l'application
              </button>
              <button
                type="button"
                onClick={() => this.handleReload(true)}
                className="w-full py-2 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs transition-colors cursor-pointer"
              >
                Ouvrir en mode compatible (sans cache local)
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
