import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SettingsProvider } from './context/SettingsContext';
import { ThemeProvider } from './context/ThemeContext';
import { RootNavigator } from './navigation/RootNavigator';
import { UpdateChecker } from './components/UpdateChecker';
import { ErrorBoundary } from './components/ErrorBoundary';
import { BridgeLinkHandler } from './components/BridgeLinkHandler';

export function AppRoot() {
  return (
    <ErrorBoundary>
      <SafeAreaProvider>
        <ThemeProvider>
          <SettingsProvider>
            <NavigationContainer>
              <UpdateChecker />
              <BridgeLinkHandler />
              <RootNavigator />
            </NavigationContainer>
          </SettingsProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </ErrorBoundary>
  );
}
