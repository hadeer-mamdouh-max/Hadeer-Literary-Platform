'use client';

import React, { useCallback, useEffect, useState } from 'react';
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
  activateTotpApi,
  AuthApiError,
  disableTotpApi,
  enrollTotpApi,
  fetchSession,
  logoutApi,
  reauthenticateApi,
} from '../../../lib/auth-api';
import type { AuthSessionResponse, AuthTotpEnrollResponse } from '@hadeer/types';

export default function SecuritySettingsPage() {
  const [session, setSession] = useState<AuthSessionResponse | null>(null);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<AuthTotpEnrollResponse | null>(null);
  const [copiedField, setCopiedField] = useState<'key' | 'uri' | null>(null);
  const [activateCode, setActivateCode] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthCode, setReauthCode] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const loadCurrentSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const current = await fetchSession();
      setSession(current);
      setCsrfToken(current?.csrfToken ?? null);
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof AuthApiError ? err.message : 'تعذّر قراءة بيانات الجلسة الحالية.'
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCurrentSession();
    return () => {
      setEnrollment(null);
      setCopiedField(null);
    };
  }, [loadCurrentSession]);

  async function handleCopyValue(field: 'key' | 'uri', value: string) {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
    } catch {
      // Clipboard API may be unavailable in restricted contexts; value remains copyable from input.
    }
  }

  async function handleStartEnrollment() {
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);

    try {
      const response = await enrollTotpApi(csrfToken);
      setEnrollment(response);
      setStatusMessage(
        'تم إنشاء طلب تفعيل المصادقة الثنائية في الحالة المعلّقة. أدخل رمزاً مكوناً من 6 أرقام لإتمام التفعيل.'
      );
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof AuthApiError ? err.message : 'تعذّر بدء تفعيل المصادقة الثنائية.'
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleActivateTotp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);

    try {
      await activateTotpApi(activateCode, csrfToken);
      setActivateCode('');
      setEnrollment(null);
      setCopiedField(null);
      setStatusMessage('تم تفعيل المصادقة الثنائية بنجاح.');
      await loadCurrentSession();
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'فشل تفعيل المصادقة الثنائية.');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleDisableTotp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);

    try {
      await disableTotpApi(disableCode, csrfToken);
      setDisableCode('');
      setStatusMessage('تم تعطيل المصادقة الثنائية.');
      await loadCurrentSession();
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'فشل تعطيل المصادقة الثنائية.');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleReauthenticate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);

    try {
      const response = await reauthenticateApi(
        reauthPassword,
        reauthCode.trim().length > 0 ? reauthCode : undefined,
        csrfToken
      );
      setReauthPassword('');
      setReauthCode('');
      if (response.status === 'AUTHENTICATED') {
        setCsrfToken(response.csrfToken);
        setSession({
          authenticated: true,
          principal: response.principal,
          capabilities: response.capabilities,
          csrfToken: response.csrfToken,
          totpEnabled: response.totpEnabled,
        });
        setStatusMessage('تم تجديد الجلسة والتحقق الأمني بنجاح.');
      }
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'فشل إعادة التحقق الأمني.');
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleLogout() {
    if (!csrfToken) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsSubmitting(true);

    try {
      await logoutApi(csrfToken);
      setSession(null);
      setCsrfToken(null);
      setEnrollment(null);
      setStatusMessage('تم إنهاء الجلسة بنجاح.');
    } catch (err: unknown) {
      setErrorMessage(err instanceof AuthApiError ? err.message : 'تعذّر تسجيل الخروج.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-bg-primary text-text-primary">
      <Section spacing="lg">
        <Container size="reading">
          <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-2">
              <Heading level={1}>إعدادات الأمان والمصادقة</Heading>
              <Text variant="body-sm" color="secondary">
                التحقق من الجلسة النشطة وإدارة المصادقة الثنائية (TOTP).
              </Text>
            </div>
            <Link href="/auth/login" variant="subtle">
              صفحة تسجيل الدخول
            </Link>
          </div>

          <Divider className="my-6" />

          {isLoading ? (
            <Text variant="body-sm" color="muted">
              جارٍ تحميل بيانات الجلسة...
            </Text>
          ) : null}

          {!isLoading && !session ? (
            <div className="space-y-4 rounded-sm border border-border-default bg-bg-surface p-6">
              <Text variant="body">لا توجد جلسة مصادق عليها حالياً.</Text>
              <Link href="/auth/login" variant="accent">
                الانتقال إلى تسجيل الدخول
              </Link>
            </div>
          ) : null}

          {!isLoading && session ? (
            <div className="space-y-8">
              <div className="space-y-2 rounded-sm border border-border-default bg-bg-surface p-6">
                <Heading level={2} variant="h3">
                  حالة الجلسة الحالية
                </Heading>
                <Text variant="body-sm">معرّف المستخدم: {session.principal.userId}</Text>
                <Text variant="body-sm">
                  مستوى الجلسة:{' '}
                  {session.principal.authenticationLevel === 'mfa'
                    ? 'مصادقة ثنائية (MFA)'
                    : 'كلمة المرور فقط'}
                </Text>
                <Text variant="body-sm">
                  المصادقة الثنائية (TOTP): {session.totpEnabled ? 'مفعّلة' : 'غير مفعّلة'}
                </Text>
                <Text variant="body-sm">
                  الصلاحيات الفعلية: {session.capabilities.join(', ') || 'لا توجد صلاحيات'}
                </Text>
                <div className="pt-3">
                  <Button variant="outline" isLoading={isSubmitting} onClick={handleLogout}>
                    تسجيل الخروج
                  </Button>
                </div>
              </div>

              {statusMessage ? (
                <Text variant="body-sm" color="accent" role="status">
                  {statusMessage}
                </Text>
              ) : null}
              {errorMessage ? <ErrorMessage>{errorMessage}</ErrorMessage> : null}

              {!session.totpEnabled ? (
                <div className="space-y-5 rounded-sm border border-border-default bg-bg-surface p-6">
                  <Heading level={2} variant="h3">
                    تفعيل المصادقة الثنائية (TOTP)
                  </Heading>
                  <Text variant="body-sm" color="secondary">
                    يتطلب بدء أو إتمام تفعيل المصادقة الثنائية إعادة تحقق أمني حديثة خلال آخر 5
                    دقائق. يظهر مفتاح الإعداد مرة واحدة فقط عند بدء التسجيل ولا يمكن استرجاعه لاحقاً.
                  </Text>

                  <div className="space-y-4">
                    <Button
                      variant="secondary"
                      isLoading={isSubmitting}
                      onClick={handleStartEnrollment}
                    >
                      بدء التسجيل المعلّق للمصادقة الثنائية
                    </Button>
                    {enrollment ? (
                      <div className="space-y-4 rounded-sm border border-border-default bg-bg-primary p-4">
                        <HelperText>
                          ينتهي التسجيل المعلّق في: {enrollment.expiresAt}. احفظ البيانات التالية في
                          تطبيق المصادقة الآن؛ ستختفي فور التفعيل أو إغلاق الصفحة.
                        </HelperText>
                        <div>
                          <Label htmlFor="totp-manual-key">المفتاح اليدوي (Manual Entry Key)</Label>
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              id="totp-manual-key"
                              type="text"
                              dir="ltr"
                              readOnly
                              value={enrollment.manualEntryKey}
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void handleCopyValue('key', enrollment.manualEntryKey)}
                            >
                              {copiedField === 'key' ? 'تم النسخ' : 'نسخ المفتاح'}
                            </Button>
                          </div>
                        </div>
                        <div>
                          <Label htmlFor="totp-provisioning-uri">رابط الإعداد (otpauth://)</Label>
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              id="totp-provisioning-uri"
                              type="text"
                              dir="ltr"
                              readOnly
                              value={enrollment.provisioningUri}
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void handleCopyValue('uri', enrollment.provisioningUri)
                              }
                            >
                              {copiedField === 'uri' ? 'تم النسخ' : 'نسخ الرابط'}
                            </Button>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <form onSubmit={handleActivateTotp} className="space-y-4">
                    <div>
                      <Label htmlFor="activate-totp-code" required>
                        رمز التحقق (6 أرقام)
                      </Label>
                      <Input
                        id="activate-totp-code"
                        type="text"
                        inputMode="numeric"
                        pattern="\d{6}"
                        maxLength={6}
                        dir="ltr"
                        required
                        value={activateCode}
                        onChange={(event) => setActivateCode(event.target.value.replace(/\D/g, ''))}
                        placeholder="000000"
                      />
                    </div>
                    <Button type="submit" isLoading={isSubmitting}>
                      تفعيل المصادقة الثنائية
                    </Button>
                  </form>
                </div>
              ) : null}

              {session.totpEnabled ? (
                <div className="space-y-5 rounded-sm border border-border-default bg-bg-surface p-6">
                  <Heading level={2} variant="h3">
                    تعطيل المصادقة الثنائية
                  </Heading>
                  {session.principal.authenticationLevel !== 'mfa' ? (
                    <Text variant="body-sm" color="muted">
                      يتطلب تعطيل المصادقة الثنائية جلسة بمستوى MFA. أعد التحقق أدناه أولاً.
                    </Text>
                  ) : (
                    <form onSubmit={handleDisableTotp} className="space-y-4">
                      <div>
                        <Label htmlFor="disable-totp-code" required>
                          رمز المصادقة الثنائية (6 أرقام)
                        </Label>
                        <Input
                          id="disable-totp-code"
                          type="text"
                          inputMode="numeric"
                          pattern="\d{6}"
                          maxLength={6}
                          dir="ltr"
                          required
                          value={disableCode}
                          onChange={(event) =>
                            setDisableCode(event.target.value.replace(/\D/g, ''))
                          }
                          placeholder="000000"
                        />
                      </div>
                      <Button type="submit" variant="outline" isLoading={isSubmitting}>
                        تعطيل المصادقة الثنائية
                      </Button>
                    </form>
                  )}
                </div>
              ) : null}

              <div className="space-y-5 rounded-sm border border-border-default bg-bg-surface p-6">
                <Heading level={2} variant="h3">
                  إعادة التحقق وتجديد الجلسة
                </Heading>
                <form onSubmit={handleReauthenticate} className="space-y-4">
                  <div>
                    <Label htmlFor="reauth-password" required>
                      كلمة المرور الحالية
                    </Label>
                    <Input
                      id="reauth-password"
                      type="password"
                      autoComplete="current-password"
                      dir="ltr"
                      required
                      value={reauthPassword}
                      onChange={(event) => setReauthPassword(event.target.value)}
                    />
                  </div>
                  {session.totpEnabled ? (
                    <div>
                      <Label htmlFor="reauth-code" required>
                        رمز المصادقة الثنائية (6 أرقام)
                      </Label>
                      <Input
                        id="reauth-code"
                        type="text"
                        inputMode="numeric"
                        pattern="\d{6}"
                        maxLength={6}
                        dir="ltr"
                        required
                        value={reauthCode}
                        onChange={(event) => setReauthCode(event.target.value.replace(/\D/g, ''))}
                        placeholder="000000"
                      />
                    </div>
                  ) : null}
                  <Button type="submit" isLoading={isSubmitting}>
                    إعادة التحقق
                  </Button>
                </form>
              </div>
            </div>
          ) : null}
        </Container>
      </Section>
    </main>
  );
}
