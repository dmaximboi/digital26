import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { useT } from "../i18n/LocaleContext";
import { apiFetch } from "../lib/authApi";
import { formatCertDate } from "../lib/dates";
import { CertificateArt } from "../components/CertificateArt";
import "./StudentCertificatesPage.css";

type Certificate = {
  id: string;
  publicId: string | null;
  type: "PARTICIPATION" | "COMPLETION";
  course: string;
  issueDate: string;
  status: "VALID" | "REVOKED" | "PENDING" | string;
  photoUrl: string | null;
  pdfUrl: string | null;
};

type Assessment = {
  id: string;
  title: string;
  score: string | null;
  maxScore: string | null;
  notes: string | null;
  takenAt: string | null;
  status: "GRADED" | "PUBLISHED" | "AWAITING_GRADE" | string;
};

type RecordsResponse = {
  student: { id: string; fullName: string; photoUrl: string | null };
  certificates: Certificate[];
  assessments: {
    performance: Assessment[];
    tests: Assessment[];
    examinations: Assessment[];
  };
};

type AssessmentTab = "performance" | "tests" | "examinations";

export function StudentCertificatesPage() {
  const t = useT();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [records, setRecords] = useState<RecordsResponse | null>(null);
  const [activeTab, setActiveTab] = useState<AssessmentTab>("examinations");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authLoading && !user) navigate("/signin", { replace: true });
    if (!authLoading && user && (user.role === "ADMIN" || user.role === "READONLY")) {
      navigate("/admin", { replace: true });
    }
  }, [authLoading, user, navigate]);

  useEffect(() => {
    if (!user || user.role !== "STUDENT") return;
    let cancelled = false;
    setLoading(true);
    apiFetch<RecordsResponse>("/api/student/records")
      .then((data) => {
        if (!cancelled) setRecords(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : t("studentRecords.loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [user, t]);

  const assessmentItems = useMemo(() => {
    if (!records) return [];
    return records.assessments[activeTab];
  }, [records, activeTab]);

  if (authLoading || loading) {
    return <section className="panel record-page"><p className="muted">{t("common.loading")}</p></section>;
  }

  if (error || !records) {
    return (
      <section className="panel record-page student-records-page">
        <p className="status error" role="alert">{error || t("studentRecords.loadFailed")}</p>
        <Link className="btn" to="/dashboard">{t("exam.backDash")}</Link>
      </section>
    );
  }

  const certificateTypes = [
    { type: "PARTICIPATION" as const, label: t("studentRecords.participation") },
    { type: "COMPLETION" as const, label: t("studentRecords.completion") },
  ];

  return (
    <section className="panel record-page student-records-page">
      <header className="student-records-heading">
        <div>
          <p className="home-kicker">{t("studentRecords.kicker")}</p>
          <h1>{t("studentRecords.title")}</h1>
          <p className="lede">{t("studentRecords.lede")}</p>
        </div>
        <div className="student-records-person">
          {records.student.photoUrl ? (
            <img src={records.student.photoUrl} alt="" />
          ) : (
            <span>{records.student.fullName.slice(0, 1).toUpperCase()}</span>
          )}
          <strong>{records.student.fullName}</strong>
        </div>
      </header>

      <section className="record-section student-records-certificates">
        <div className="student-records-section-head">
          <h2>{t("studentRecords.certificates")}</h2>
          <span>{records.certificates.length}</span>
        </div>
        {certificateTypes.map(({ type, label }) => {
          const matching = records.certificates.filter((certificate) => certificate.type === type);
          return (
            <div className="student-records-cert-group" key={type}>
              <h3>{label}</h3>
              {matching.length === 0 ? (
                <p className="muted student-records-empty">{t("studentRecords.notIssued")}</p>
              ) : (
                matching.map((certificate) => (
                  <article className="student-records-cert" key={certificate.id}>
                    <div className="student-records-cert-meta">
                      <span className={certificate.status === "VALID" ? "student-records-status is-valid" : "student-records-status"}>
                        {certificate.status === "VALID"
                          ? t("studentRecords.valid")
                          : certificate.status === "REVOKED"
                            ? t("studentRecords.revoked")
                            : certificate.status}
                      </span>
                      <span>{formatCertDate(certificate.issueDate)}</span>
                    </div>
                    <div className="verify-cert-wrap">
                      <CertificateArt
                        publicId={certificate.publicId || undefined}
                        displayName={records.student.fullName}
                        type={certificate.type}
                        course={certificate.course}
                        issueDate={certificate.issueDate}
                        photoUrl={certificate.photoUrl || records.student.photoUrl}
                      />
                    </div>
                    <div className="student-records-cert-actions">
                      {certificate.publicId && (
                        <Link className="btn primary" to={`/verify/${encodeURIComponent(certificate.publicId)}`}>
                          {t("studentRecords.viewVerify")}
                        </Link>
                      )}
                      {certificate.pdfUrl?.startsWith("https://") && (
                        <a className="btn" href={certificate.pdfUrl} target="_blank" rel="noreferrer noopener">
                          {t("studentRecords.downloadPdf")}
                        </a>
                      )}
                    </div>
                  </article>
                ))
              )}
            </div>
          );
        })}
      </section>

      <section className="record-section student-records-assessments">
        <div className="student-records-section-head">
          <h2>{t("studentRecords.assessments")}</h2>
        </div>
        <div className="record-tabs" role="tablist" aria-label={t("studentRecords.assessments")}>
          {([
            ["examinations", t("record.tab.exam")],
            ["tests", t("record.tab.test")],
            ["performance", t("record.tab.performance")],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={activeTab === id ? "is-active" : undefined}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        {assessmentItems.length === 0 ? (
          <p className="muted">{t("studentRecords.noAssessments")}</p>
        ) : (
          <ul className="record-assess">
            {assessmentItems.map((item) => (
              <li key={item.id}>
                <div>
                  <strong>{item.title}</strong>
                  {item.notes && <p>{item.notes}</p>}
                </div>
                <div className="record-assess__meta">
                  {item.status === "AWAITING_GRADE" || (item.status === "PUBLISHED" && item.score === null) ? (
                    <span className="student-records-awaiting">{t("studentRecords.awaitingGrade")}</span>
                  ) : (item.score !== null || item.maxScore !== null) ? (
                    <span>{item.score ?? "—"}{item.maxScore ? ` / ${item.maxScore}` : ""}</span>
                  ) : null}
                  {item.takenAt && <em>{formatCertDate(item.takenAt)}</em>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="record-back"><Link to="/dashboard">{t("exam.backDash")}</Link></p>
    </section>
  );
}
