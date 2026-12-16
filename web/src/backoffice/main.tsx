import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import '../shared/styles.css';
import { I18nProvider } from '../shared/i18n';
import { PilotBanner, SimulatedInbox } from '../shared/pilot';
import { BackofficeApp } from './BackofficeApp';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <PilotBanner />
      <SimulatedInbox />
      <BrowserRouter>
        <BackofficeApp />
      </BrowserRouter>
    </I18nProvider>
  </StrictMode>,
);
