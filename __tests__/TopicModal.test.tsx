import { fireEvent, render, screen } from "@testing-library/react";
import TopicModal from "@/components/TopicModal";

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

function preview(status: number) {
  global.fetch = jest.fn().mockResolvedValue({ ok: false, status });
  const onAdd = jest.fn();
  render(<TopicModal onAdd={onAdd} onClose={jest.fn()} existingTopics={[]} colorIndex={0} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ocean tides and coastal erosion" } });
  fireEvent.click(screen.getByRole("button", { name: "Generate preview" }));
  return onAdd;
}

it("offers the complete original query on 503 and saves only after confirmation", async () => {
  const onAdd = preview(503);
  expect(await screen.findByRole("status")).toHaveTextContent("AI suggestions are unavailable");
  expect(onAdd).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add topic" }));
  expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({
    shortLabel: "Ocean tides", searchQueries: ["Ocean tides and coastal erosion"],
  }));
});

it("requires sign-in on 401 and never substitutes a local preview", async () => {
  const onAdd = preview(401);
  expect(await screen.findByText(/reload the page and sign in/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add topic" })).toBeNull();
  expect(onAdd).not.toHaveBeenCalled();
});
