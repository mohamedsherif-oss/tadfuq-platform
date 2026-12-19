import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import '../shared/styles.css';
import { I18nProvider } from '../shared/i18n';
import { PilotBanner, SimulatedInbox } from '../shared/pilot';
import { PortalApp } from './PortalApp';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <PilotBanner />
      <SimulatedInbox />
      <BrowserRouter>
        <PortalApp />
      </BrowserRouter>
    </I18nProvider>
  </StrictMode>,
);
