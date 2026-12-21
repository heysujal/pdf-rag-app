'use client';

import { Button } from '@/components/ui/button';
import { useUser } from '@clerk/nextjs';
import { CheckCircle2, FileText, Loader2, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

type UploadStatus = 'idle' | 'uploading' | 'processing' | 'success' | 'error';

const POLL_MS = 2000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;

export function FileUpload() {
  const [fileName, setFileName] = useState<string | null>(null);
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const { user } = useUser();
  const email = user?.primaryEmailAddress?.emailAddress;
  const fileInputRef = useRef<HTMLInputElement>(null);

  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (pollRef.current) clearTimeout(pollRef.current); }, []);

  // Poll the server until the worker has finished embedding the PDF
  const pollStatus = (jobId: string | number, userEmail: string, startedAt = Date.now()) => {
    pollRef.current = setTimeout(async () => {
      try {
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_API_URL}/upload/status/${jobId}?email=${encodeURIComponent(userEmail)}`
        );
        const data = await res.json().catch(() => ({}));
        if (data?.state === 'completed') {
          setStatus('success');
          setStatusMessage('Ready! You can now ask questions about this PDF.');
          return;
        }
        if (data?.state === 'failed') {
          setStatus('error');
          setStatusMessage(`Processing failed${data?.error ? `: ${data.error}` : ''}. Please try again.`);
          return;
        }
        if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
          setStatus('error');
          setStatusMessage('Processing is taking too long. Please try again.');
          return;
        }
      } catch {
        // transient network error: keep polling until the timeout
      }
      pollStatus(jobId, userEmail, startedAt);
    }, POLL_MS);
  };

  const openFilePicker = () => fileInputRef.current?.click();

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !email) return;

    setFileName(file.name);
    if (pollRef.current) clearTimeout(pollRef.current);
    setStatus('uploading');
    setStatusMessage('');

    const formData = new FormData();
    formData.append('pdfFile', file);
    formData.append('email', email);

    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/upload/pdf`, {
        method: 'POST',
        body: formData,
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        const msg = typeof data?.error === 'string' ? data.error : 'Upload failed';
        setStatus('error');
        setStatusMessage(data?.details ? `${msg}: ${data.details}` : msg);
        return;
      }

      if (data?.jobId === undefined) {
        setStatus('success');
        setStatusMessage(data?.message ?? 'PDF uploaded.');
      } else {
        setStatus('processing');
        setStatusMessage('Reading and indexing your PDF… this usually takes 10–30 seconds.');
        pollStatus(data.jobId, email);
      }
    } catch {
      setStatus('error');
      setStatusMessage('Network error. Please try again.');
    } finally {
      e.target.value = '';
    }
  };

  if (!email) {
    return (
      <div className="flex h-full min-h-[200px] items-center justify-center text-muted-foreground text-sm">
        Sign in to upload PDFs.
      </div>
    );
  }

  const isUploading = status === 'uploading';
  const isBusy = isUploading || status === 'processing';

  return (
    <div className="flex h-full flex-col items-center justify-center p-6">
      <div className="w-full max-w-sm space-y-6 text-center">
        <div className="space-y-2">
          <div className="mx-auto flex size-14 items-center justify-center rounded-2xl bg-muted">
            <FileText className="size-7 text-muted-foreground" aria-hidden />
          </div>
          <h2 className="font-semibold text-foreground">Upload PDF</h2>
          <p className="text-sm text-muted-foreground">
            Add a PDF to ask questions about it. Processing may take a moment.
          </p>
        </div>

        <div className="space-y-3">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={handleFileChange}
            disabled={isBusy}
            aria-label="Choose PDF file"
          />
          <Button
            type="button"
            variant="outline"
            size="lg"
            onClick={openFilePicker}
            disabled={isBusy}
            className="w-full gap-2"
          >
            {isBusy ? (
              <>
                <Loader2 className="size-4 animate-spin shrink-0" aria-hidden />
                <span>{isUploading ? 'Uploading…' : 'Processing…'}</span>
              </>
            ) : status === 'success' ? (
              <>
                <CheckCircle2 className="size-4 shrink-0 text-green-600" aria-hidden />
                <span className="truncate">{fileName} — upload another</span>
              </>
            ) : (
              <>
                <Upload className="size-4 shrink-0" aria-hidden />
                <span>{fileName ?? 'Choose PDF'}</span>
              </>
            )}
          </Button>

          {fileName && status !== 'idle' && (
            <p
              className={cn(
                'text-xs transition-opacity',
                status === 'success' && 'text-green-600 dark:text-green-400',
                status === 'error' && 'text-destructive'
              )}
              role="status"
            >
              {status === 'uploading'
                ? 'Sending…'
                : statusMessage}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
