import StudentEntryPage from "./StudentEntryPage";

// A request can redirect based on its session cookies.
export const dynamic = "force-dynamic";

export default function Home() {
  return <StudentEntryPage />;
}
