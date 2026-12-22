'use client';

import React, { useEffect, useState } from 'react';
import {
  Button,
  Container,
  Divider,
  ErrorMessage,
  Heading,
  HelperText,
  Input,
  Label,
  Link,
  Section,
  Text,
} from '../../../components/ui';
import {
  AuthApiError,
  fetchSession,
  loginWithPasswordApi,
  logoutApi,
  verifyMfaChallengeApi,
} from '../../../lib/auth-api';
import type { AuthSessionResponse } from '@hadeer/types';

type LoginStep = 'PASSWORD' | 'MFA' | 'AUTHENTICATED';

export default function LoginPage() {
  const [step, setStep] = useState<LoginStep>('PASSWORD');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaExpiresAt, setMfaExpiresAt] = useState<string | null>(null);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [session, setSession] = useState<AuthSessionResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isCheckingSession, setIsCheckingSession] = useState(true);

  useEffect(() => {
    let active = true;
    void fetchSession()
      .then((currentSession) => {
        if (!active) {
          return;
        }
        if (currentSession) {
          setSession(currentSession);
          setCsrfToken(currentSession.csrfToken);
          setStep('AUTHENTICATED');
        }
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        if (err instanceof AuthApiError) {
          setErrorMessage(err.message);
        }
      })
      .finally(() => {
        if (active) {
          setIsCheckingSession(false);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  async function handlePasswordSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);
    setIsLoading(true);

    try {
      const response = await loginWithPasswordApi(email, password);
      setPassword('');

      if (response.status === 'MFA_REQUIRED') {
        setCsrfToken(response.csrfToken);
        setMfaExpiresAt(response.expiresAt);
        setMfaCode('');
        setStep('MFA');
        return;
      }

      setCsrfToken(response.csrfToken);
      setSession({
        authenticated: true,
        principal: response.principal,
        capabilities: response.capabilities,
        csrfToken: response.csrfToken,
        totpEnabled: response.totpEnabled,
      });
      setStep('AUTHENTICATED');
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'تعذّر تسجيل الدخول.');
    } finally {
      setIsLoading(false);
    }
  }

  async function handleMfaSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!csrfToken) {
      setErrorMessage('انتهت جلسة التحقق المؤقتة. يُرجى تسجيل الدخول من جديد.');
      setStep('PASSWORD');
      return;
    }

    setErrorMessage(null);
    setIsLoading(true);

    try {
      const response = await verifyMfaChallengeApi(mfaCode, csrfToken);
      if (response.status === 'AUTHENTICATED') {
        setCsrfToken(response.csrfToken);
        setSession({
          authenticated: true,
          principal: response.principal,
          capabilities: response.capabilities,
          csrfToken: response.csrfToken,
          totpEnabled: response.totpEnabled,
        });
        setMfaCode('');
        setMfaExpiresAt(null);
        setStep('AUTHENTICATED');
      }
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'تعذّر التحقق من الرمز.');
    } finally {
      setIsLoading(false);
    }
  }

  async function handleLogout() {
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setIsLoading(true);
    try {
      await logoutApi(csrfToken);
      setSession(null);
      setCsrfToken(null);
      setMfaExpiresAt(null);
      setStep('PASSWORD');
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'تعذّر تسجيل الخروج.');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-bg-primary text-text-primary">
      <Section spacing="lg">
        <Container size="reading">
          <div className="mb-8 space-y-2">
            <Heading level={1}>تسجيل الدخول</Heading>
            <Text variant="body-sm" color="secondary">
              الوصول الآمن إلى منصة هدير الأدبية عبر الجلسة المحمية على الخادم.
            </Text>
          </div>

          <Divider className="my-6" />

          {isCheckingSession ? (
            <Text variant="body-sm" color="muted">
              جارٍ التحقق من الجلسة الحالية...
            </Text>
          ) : null}

          {!isCheckingSession && step === 'PASSWORD' ? (
            <form onSubmit={handlePasswordSubmit} className="space-y-5">
              <div>
                <Label htmlFor="login-email" required>
                  البريد الإلكتروني
                </Label>
                <Input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  dir="ltr"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="user@example.com"
                />
              </div>

              <div>
                <Label htmlFor="login-password" required>
                  كلمة المرور
                </Label>
                <Input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  dir="ltr"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>

              {errorMessage ? <ErrorMessage>{errorMessage}</ErrorMessage> : null}

              <div className="flex flex-wrap items-center gap-4 pt-2">
                <Button type="submit" isLoading={isLoading}>
                  تسجيل الدخول
                </Button>
                <Link href="/" variant="subtle">
                  العودة إلى الرئيسية
                </Link>
              </div>
            </form>
          ) : null}

          {!isCheckingSession && step === 'MFA' ? (
            <form onSubmit={handleMfaSubmit} className="space-y-5">
              <Text variant="body-sm" color="secondary">
                أدخل رمز التحقق المكون من 6 أرقام من تطبيق المصادقة الثنائية.
              </Text>
              {mfaExpiresAt ? (
                <HelperText>ينتهي رمز التحدي المؤقت في: {mfaExpiresAt}</HelperText>
              ) : null}

              <div>
                <Label htmlFor="mfa-code" required>
                  رمز المصادقة الثنائية (TOTP)
                </Label>
                <Input
                  id="mfa-code"
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  autoComplete="one-time-code"
                  dir="ltr"
                  required
                  value={mfaCode}
                  onChange={(event) => setMfaCode(event.target.value.replace(/\D/g, ''))}
                  placeholder="000000"
                />
              </div>

              {errorMessage ? <ErrorMessage>{errorMessage}</ErrorMessage> : null}

              <div className="flex flex-wrap items-center gap-4 pt-2">
                <Button type="submit" isLoading={isLoading}>
                  تأكيد الدخول
                </Button>
                <Button
                  variant="outline"
                  disabled={isLoading}
                  onClick={() => {
                    setStep('PASSWORD');
                    setCsrfToken(null);
                    setMfaCode('');
                    setErrorMessage(null);
                  }}
                >
                  تغيير الحساب
                </Button>
              </div>
            </form>
          ) : null}

          {!isCheckingSession && step === 'AUTHENTICATED' && session ? (
            <div className="space-y-5 rounded-sm border border-border-default bg-bg-surface p-6">
              <Heading level={2} variant="h3">
                تم تسجيل الدخول بنجاح
              </Heading>
              <div className="space-y-2 text-sm text-text-secondary">
                <Text variant="body-sm">معرّف المستخدم: {session.principal.userId}</Text>
                <Text variant="body-sm">
                  مستوى المصادقة:{' '}
                  {session.principal.authenticationLevel === 'mfa'
                    ? 'مصادقة ثنائية (MFA)'
                    : 'كلمة المرور فقط'}
                </Text>
                <Text variant="body-sm">
                  المصادقة الثنائية (TOTP): {session.totpEnabled ? 'مفعّلة' : 'غير مفعّلة'}
                </Text>
                <Text variant="body-sm">
                  الأدوار: {session.principal.roles.join(', ') || 'بدون أدوار'}
                </Text>
              </div>

              {errorMessage ? <ErrorMessage>{errorMessage}</ErrorMessage> : null}

              <div className="flex flex-wrap items-center gap-4 pt-2">
                <Link href="/auth/security" variant="accent">
                  إدارة الأمان والمصادقة الثنائية
                </Link>
                <Button variant="outline" isLoading={isLoading} onClick={handleLogout}>
                  تسجيل الخروج
                </Button>
              </div>
            </div>
          ) : null}
        </Container>
      </Section>
    </main>
  );
}
