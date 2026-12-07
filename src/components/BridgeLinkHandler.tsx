import { useEffect, useRef } from 'react';
import { Alert, Linking } from 'react-native';
import { useSettings } from '../context/SettingsContext';
import { checkBridge, parseBridgeLink } from '../services/claude';

// Принимает ссылку peakwise://bridge?url=...&token=..., которую печатает мост,
// и сохраняет адрес и токен — вводить их руками не нужно.
export function BridgeLinkHandler() {
  const { setBridge, isLoaded } = useSettings();
  // setBridge пересоздаётся на каждый рендер провайдера — держим его в ref,
  // чтобы эффект (и getInitialURL) отработал один раз.
  const setBridgeRef = useRef(setBridge);
  setBridgeRef.current = setBridge;

  useEffect(() => {
    if (!isLoaded) return;

    const handle = async (link?: string | null) => {
      if (!link) return;
      const bridge = parseBridgeLink(link);
      if (!bridge) return;
      await setBridgeRef.current(bridge);
      const health = await checkBridge(bridge);
      Alert.alert(
        health.ok ? 'Claude подключён' : 'Мост сохранён',
        health.ok
          ? `Claude Code ${health.version ?? ''}${health.subscription ? ` · подписка ${health.subscription}` : ''}`
          : `Адрес и токен сохранены, но проверка не прошла:\n${health.error ?? ''}`,
      );
    };

    Linking.getInitialURL().then(handle).catch(() => {});
    const sub = Linking.addEventListener('url', e => { handle(e.url); });
    return () => sub.remove();
  }, [isLoaded]);

  return null;
}
