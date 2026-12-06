
import type { NavigationItem, PageId } from "../types";
import PageHeader from "../components/PageHeader";
import Icon from "../components/Icon";
import DataVersionInfo from "../components/DataVersionInfo";

interface HomeProps {
    navigation: NavigationItem[];
    onNavigate: (page: PageId) => void;
}

export default function Home({
    navigation,
    onNavigate,
}: HomeProps) {
    const categories = navigation.filter(
        (item) => item.id !== "home"
    );

    return (
      <div className="home-page">
        <section className="welcome-section">
          <div className="welcome-content">
          </div>
        </section>

        <section className="section-block">
          <div className="section-heading">
            <PageHeader
              title="功能分類"
              description="選擇想使用的功能，開始探索夢樂園。"
              size="medium"
              as="h2"
              iconVariant="plain"
            />
          </div>

          <div className="category-grid">
            {categories.map((item) => (
              <button
                key={item.id}
                type="button"
                className="category-card"
                onClick={() => onNavigate(item.id)}
              >
                <span className="category-icon">
                  <Icon name={item.icon} />
                </span>

                <span className="category-text">
                  <span className="category-title">{item.label}</span>

                  <span className="category-description">
                    {item.description}
                  </span>
                </span>

                <span className="category-arrow">→</span>
              </button>
            ))}
          </div>
        </section>

        <DataVersionInfo />

        <section className="data-version-section" aria-label="特別感謝">
          <div className="data-version-heading">
            <h2>特別感謝</h2>
          </div>

          <div className="data-version-grid">
            {[
              { label: "角色資料蒐集", name: "@mookhyang" },
              { label: "活動排程整理", name: "@0.1" },
            ].map((item) => (
              <div className="data-version-item" key={item.label}>
                <span className="data-version-label">{item.label}</span>
                <strong className="data-version-number">{item.name}</strong>
              </div>
            ))}
          </div>
        </section>
      </div>
    );
}
