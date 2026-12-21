import { Link } from 'wouter';
import { PageTitle } from '../components/layout.tsx';

export function NotFound() {
  return (
    <PageTitle
      lead={
        <>
          This page doesn’t exist. <Link href="/">Go to the start page</Link>.
        </>
      }
    >
      Page not found
    </PageTitle>
  );
}
